import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { z } from "zod";
import { errorFromInfo, errorInfo, BeavoryError } from "../src/errors.js";
import { MockRuntime } from "../src/testing/mock-runtime.js";
import { createMemoryBackend } from "../src/state/memory-backend.js";
import { guardStorage } from "../src/state/storage-errors.js";
import { providerCall } from "../src/models/stream.js";
import { PluginHost } from "../src/plugins/host.js";
import { executeTool } from "../src/engine/tool-executor.js";
import { defineTool, type ToolExecutionContext } from "../src/tools/tool.js";
import type { ErrorInfo } from "../src/errors.js";
import { stream as streamHooks } from "../src/events/type.js";
import { MessageCodec } from "../src/messages/codec.js";
import { AssistantMessage, HumanMessage } from "../src/messages/message.js";

class PluginFailure extends BeavoryError {
  readonly name = "PluginFailure";
  constructor(readonly operation: string) {
    super("PluginFailure", "Plugin operation failed", {
      source: "plugin", details: { operation },
    });
  }
}
class OtherFailure extends BeavoryError { }

it("inherits a class-specific instance guard without using names or constructing errors", () => {
  const error: unknown = new PluginFailure("read");
  expect(BeavoryError.isInstance(error)).toBe(true);
  expect(PluginFailure.isInstance(error)).toBe(true);
  expect(OtherFailure.isInstance(error)).toBe(false);
  expect(PluginFailure.isInstance(new BeavoryError("test", "base"))).toBe(false);
  const SameName = class PluginFailure extends BeavoryError { };
  expect(PluginFailure.isInstance(new SameName("other", "same name"))).toBe(false);
  class Descendant extends PluginFailure { readonly additional = true; }
  expect(PluginFailure.isInstance(new Descendant("write"))).toBe(true);
  expect(Descendant.isInstance(error)).toBe(false);
  expect(Object.hasOwn(PluginFailure, "isInstance")).toBe(false);
});

it("returns false safely for unknown inputs, lookalikes and hostile prototype lookups", () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const value of [
    undefined, null, false, 0, "error", Symbol("error"), {}, new Error("native"),
    { name: "BeavoryError", code: "test", message: "lookalike" },
    new Proxy({}, { getPrototypeOf() { throw Error("no prototype access"); } }), revoked.proxy,
  ]) expect(BeavoryError.isInstance(value)).toBe(false);
});

it("keeps native causes and declared source separate from hierarchy and boundary attribution", () => {
  const cause = Error("underlying");
  const error = new BeavoryError("OperationFailed", "Failed", {
    source: "application", details: { operation: "save" }, cause,
  });
  expect(error.cause).toBe(cause);
  expect(error.stack).toContain("Failed");
  expect(errorInfo(error, { source: "plugin", pluginId: "outer" })).toMatchObject({
    source: "application", code: "OperationFailed", details: { operation: "save" },
  });
  expect(errorInfo(new PluginFailure("read"))).toMatchObject({ source: "plugin", name: "PluginFailure" });
  const info = JSON.parse(JSON.stringify(new BeavoryError("InvalidData", "Bad", { details: { field: "x" } })));
  expect(BeavoryError.isInstance(info)).toBe(false);
  expect(errorFromInfo(info)).toMatchObject({ code: "InvalidData", details: { field: "x" }, source: "beavory" });
});

it.each(["beavory", "provider"] as const)("attributes %s errors without changing their declared source", async (source) => {
  class BoundaryFailure extends BeavoryError {
    constructor() { super(source === "provider" ? "StorageUnavailable" : "InvalidData", "Operation failed", { source }); }
  }
  const providerError = new BoundaryFailure();
  expect(() => providerCall({ providerId: "custom", modelId: "model" }, () => { throw providerError; })).toThrow(providerError);
  expect(errorInfo(providerError)).toMatchObject({ source, providerId: "custom", modelId: "model" });

  const backend = createMemoryBackend();
  const storageError = new BoundaryFailure();
  backend.records.append = async () => { throw storageError; };
  try {
    await expect(guardStorage(backend).records.append({ namespace: "audit", data: {} })).rejects.toBe(storageError);
    expect(errorInfo(storageError)).toMatchObject({ source, backendId: backend.id });
  } finally { await backend.close(); }

  const toolError = new BoundaryFailure();
  const tool = defineTool({
    name: "read", description: "Read", inputSchema: z.object({}),
    execute() { throw toolError; },
  });
  await expect(executeTool(tool, {}, {
    signal: new AbortController().signal,
  } as ToolExecutionContext)).rejects.toBe(toolError);
  expect(errorInfo(toolError)).toMatchObject({ source, toolName: "read" });

  const diagnostics: ErrorInfo[] = [];
  const host = new PluginHost({ diagnostics: (info) => { diagnostics.push(info); } });
  try {
    await host.attach({
      id: "provider-hook", setup(beavory) {
        beavory.hook("ready", () => { throw new BoundaryFailure(); });
      }
    });
    // A reserved framework code from a provider must remain a notification failure.
    await expect(host.dispatch("ready", { agentId: "agent" })).resolves.toBeUndefined();
    expect(diagnostics[0]).toMatchObject({ source, pluginId: "provider-hook", eventId: "ready" });
    const setupError = new BoundaryFailure();
    await expect(host.attach({ id: "provider-setup", setup() { throw setupError; } })).rejects.toBe(setupError);
    expect(diagnostics[1]).toMatchObject({ source, pluginId: "provider-setup" });
  } finally { await host.dispose(); }
});

it("reports a notification hook's unreadable failure instead of throwing while reading it", async () => {
  const diagnostics: ErrorInfo[] = [];
  const host = new PluginHost({ diagnostics: (info) => { diagnostics.push(info); } });
  const boom = () => { throw new Error("getter boom"); };
  try {
    await host.attach({
      id: "hostile", setup(beavory) {
        beavory.hook("ready", () => { throw new Proxy(new BeavoryError("StorageUnavailable", "m"), { get: boom }); });
      }
    });
    await expect(host.dispatch("ready", { agentId: "agent" })).resolves.toBeUndefined();
    expect(diagnostics[0]).toMatchObject({ source: "plugin", pluginId: "hostile", eventId: "ready" });
  } finally { await host.dispose(); }
});

it.each(["StorageUnavailable", "CommitConflict", "OwnershipLost"])("propagates framework %s from notification hooks", async (code) => {
  const error = new BeavoryError(code, "Recovery required");
  const host = new PluginHost();
  try {
    await host.attach({
      id: "recovery", setup(beavory) {
        beavory.hook("ready", () => { throw error; });
      }
    });
    await expect(host.dispatch("ready", { agentId: "agent" })).rejects.toBe(error);
  } finally { await host.dispose(); }
});

it("supports frozen custom storage ports", async () => {
  const backend = createMemoryBackend();
  Object.freeze(backend.sessions);
  const guarded = guardStorage(backend);
  try { await expect(guarded.sessions.get("missing")).resolves.toBeNull(); }
  finally { await guarded.close(); }
});

it("keeps storage provenance when a registered backend fails during plugin cleanup", async () => {
  const h = await MockRuntime.create();
  const original = h.backend.close;
  const error = Error("Storage close failed");
  h.backend.close = async () => { throw error; };
  try {
    await h.dispose();
    expect(errorInfo(error)).toMatchObject({ source: "storage", backendId: h.backend.id });
  } finally { await original(); }
});

it("marks failures from every registered storage port without replacing the exception", async () => {
  const h = await MockRuntime.create();
  try {
    const operations = [
      ["records", "append"], ["records", "get"], ["records", "list"],
      ["sessions", "get"], ["ownedState", "get"], ["threads", "get"],
      ["checkpoints", "get"], ["executions", "get"], ["ownership", "acquire"], ["commits", "lookupCommit"],
    ] as const;
    for (const [port, method] of operations) {
      const error = Object.assign(new Error("Offline"), { code: "ECONNRESET" });
      const raw = h.backend[port] as any, original = raw[method];
      raw[method] = async () => { throw error; };
      try {
        await expect((h.controller.backend[port] as any)[method]("missing")).rejects.toBe(error);
        expect(errorInfo(error)).toMatchObject({ source: "storage", backendId: h.backend.id, code: "ECONNRESET" });
      } finally { raw[method] = original; }
    }
  } finally { await h.dispose(); }
});

it("retains the provider origin and SDK fields across outer catches", () => {
  const error = Object.assign(new Error("Rate limited"), {
    name: "RateLimitError",
    code: "rate_limit_exceeded",
    status: 429,
    request_id: "request-1",
  });
  expect(
    errorInfo(error, {
      source: "provider",
      providerId: "openai",
      modelId: "x",
    }),
  ).toMatchObject({
    source: "provider",
    providerId: "openai",
    modelId: "x",
    name: "RateLimitError",
    code: "rate_limit_exceeded",
    message: "Rate limited",
    details: { status: 429, request_id: "request-1" },
  });
  expect(errorInfo(error).source).toBe("provider");
});

it("identifies framework errors and plain core exceptions without an unknown source", () => {
  expect(new BeavoryError("ThreadBusy", "Busy").toJSON()).toMatchObject({
    source: "beavory",
    code: "ThreadBusy",
  });
  expect(errorInfo(new TypeError("Core bug"))).toMatchObject({
    source: "beavory",
    name: "TypeError",
    code: "TypeError",
  });
});

it("reads any thrown value without throwing, as if an unreadable property were missing", () => {
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();
  const boom = () => { throw new Error("getter boom"); };
  const throwing = (key: string) => Object.defineProperty(new Error("m"), key, { get: boom });
  expect(errorInfo(revoked)).toEqual({ source: "beavory", name: "Error", code: "Error", message: "", retryable: false });
  expect(errorInfo(new Proxy(new Error("m"), { get: boom })))
    .toEqual({ source: "beavory", name: "Error", code: "Error", message: "", retryable: false });
  expect(errorInfo(throwing("name"))).toEqual({ source: "beavory", name: "Error", code: "Error", message: "m", retryable: false });
  expect(errorInfo(throwing("status"))).toEqual({ source: "beavory", name: "Error", code: "Error", message: "m", retryable: false });
  expect(errorInfo(throwing("message"))).toEqual({ source: "beavory", name: "Error", code: "Error", message: "", retryable: false });
  expect(errorInfo(throwing("code"))).toEqual({ source: "beavory", name: "Error", code: "Error", message: "m", retryable: false });
  expect(errorInfo(throwing("retryable")).retryable).toBe(false);
  expect(errorInfo(Object.defineProperty(new Error("m"), "constructor", { get: boom })).name).toBe("Error");
  // A readable message that is not a string keeps its text; an object message has none.
  expect(errorInfo(Object.assign(new Error(), { message: 42 })).message).toBe("42");
  expect(errorInfo(Object.assign(new Error(), { message: false })).message).toBe("false");
  expect(errorInfo(Object.assign(new Error(), { message: { text: "m" } })).message).toBe("");
  // A declared but unset message field (useDefineForClassFields) has no text either.
  expect(errorInfo(Object.assign(new Error("m"), { message: undefined })).message).toBe("");
  expect(errorInfo(Object.assign(new Error("m"), { message: null })).message).toBe("");
  // Neither an Error nor convertible to text.
  expect(errorInfo(Object.create(null)).message).toBe("");
  // A persisted origin survives: the reads that throw do not stop errorInfo from recording it.
  const tagged = throwing("name");
  errorInfo(tagged, { source: "tool", toolName: "read" });
  expect(errorInfo(tagged)).toMatchObject({ source: "tool", toolName: "read" });
});

it("fails a tool call or a model call that throws an unreadable value like any other failure", async () => {
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();
  const read = defineTool({ name: "read", description: "Read", inputSchema: z.object({}), execute() { throw revoked; } });
  const harness = await MockRuntime.create({
    tools: { read },
    modelScripts: [
      { response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "read", toolCallId: "call", arguments: {} }])) } },
      { text: "done" },
    ],
  });
  try {
    const run = async () => {
      const thread = await harness.createThread();
      const events = await harness.collect(harness.admit({
        kind: "input", threadId: thread.id, input: [MessageCodec.encode(new HumanMessage("go"))], model: harness.provider.ref,
      }));
      return events.find((event) => event.type === streamHooks.end)!.payload;
    };
    expect(await run()).toMatchObject({ status: "completed" });
    // The model reads the tool's failure from errorInfo, not a TypeError raised while reading it.
    expect(JSON.stringify(harness.provider.calls[1]!.messages)).not.toContain("revoked");
    harness.provider.stream = () => { throw revoked; };
    expect(await run()).toMatchObject({ status: "failed", error: { name: "Error", code: "Error", message: "" } });
  } finally { await harness.dispose(); }
});

it("reports a network failure as retryable, unless the error says otherwise (C7)", async () => {
  const network = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error("socket"), { code }) });
  const codes = [
    "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ENETUNREACH", "EHOSTUNREACH", "ECONNABORTED",
  ];
  for (const code of codes) {
    expect(errorInfo(network(code)).retryable, code).toBe(true);
    expect(errorInfo(Object.assign(new Error("socket"), { code })).retryable, code).toBe(true);
    // An SDK that wraps fetch's error again, as the OpenAI SDK's APIConnectionError does.
    expect(errorInfo(Object.assign(new Error("Connection error."), { cause: network(code) })).retryable, code).toBe(true);
  }
  // Not only Error instances: a plain object, a plain-object cause and an error from another realm.
  expect(errorInfo({ code: "ECONNRESET" }).retryable).toBe(true);
  expect(errorInfo(new Error("m", { cause: { code: "ECONNRESET" } })).retryable).toBe(true);
  expect(errorInfo(runInNewContext(`Object.assign(new Error("socket"), { code: "ECONNRESET" })`)).retryable).toBe(true);
  expect(errorInfo(new Error("m", { cause: { name: "AbortError", cause: { code: "ECONNRESET" } } })).retryable).toBe(false);
  // A cause chain that loops ends without a match.
  const looped: { code: string; cause?: unknown } = { code: "ENOENT" };
  looped.cause = looped;
  expect(errorInfo(looped).retryable).toBe(false);
  // A cause that throws on read, or makes a new cause on every read, is not a network failure, and never throws.
  const throwing = new Proxy({}, { get() { throw new Error("getter boom"); } });
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();
  class Endless { get cause() { return new Endless(); } }
  for (const cause of [throwing, revoked, new Endless()]) {
    const started = Date.now();
    expect(errorInfo(new Error("m", { cause })).retryable).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  }
  // A network code below the depth limit is still found.
  expect(errorInfo(Array.from({ length: 10 }).reduce<unknown>((cause) => new Error("wrap", { cause }), { code: "ECONNRESET" })).retryable)
    .toBe(true);
  // A timeout signal's TimeoutError, as fetch rejects with when AbortSignal.timeout fires.
  expect(errorInfo(new DOMException("The operation was aborted due to timeout", "TimeoutError")).retryable).toBe(true);
  // A real fetch to a port nothing listens on.
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  const refused = await fetch(`http://127.0.0.1:${port}`).catch((error: unknown) => error);
  expect(errorInfo(refused)).toMatchObject({ name: "TypeError", retryable: true });
  for (const error of [
    new TypeError("Invalid URL"), network("ERR_INVALID_URL"), Object.assign(new Error("m"), { code: "ENOENT" }),
    // A caller's abort is not a network failure.
    new DOMException("This operation was aborted", "AbortError"), new Error("m", { cause: new DOMException("aborted", "AbortError") }),
    // An explicit value wins.
    Object.assign(network("ECONNRESET"), { retryable: false }), new BeavoryError("X", "m", { cause: network("ECONNRESET") }),
  ])
    expect(errorInfo(error).retryable).toBe(false);
});

it("reports retryable from the error itself or its HTTP status (C7)", () => {
  const retryable = [
    new BeavoryError("X", "m", { retryable: true }),
    Object.assign(new Error("m"), { retryable: true }),
    { status: 408 }, { status: 429 }, { status: 500 }, { status: 503 },
  ];
  for (const error of retryable) expect(errorInfo(error).retryable).toBe(true);
  const final = [
    { status: 404 }, { status: "503" }, { status: NaN }, new Error("m"), new BeavoryError("X", "m"),
    // An error's own value wins over its status.
    Object.assign(new Error("m"), { retryable: false, status: 503 }),
    new BeavoryError("X", "m", { details: { status: 503 } }),
  ];
  for (const error of final) expect(errorInfo(error).retryable).toBe(false);
  expect(new BeavoryError("X", "m", { retryable: true }).retryable).toBe(true);
  expect(new BeavoryError("X", "m").retryable).toBe(false);
  // A persisted ErrorInfo rebuilt into an error keeps its value.
  for (const info of [errorInfo(new BeavoryError("X", "m", { retryable: true })), errorInfo(Object.assign(new Error("m"), { retryable: true }), { source: "provider" })])
    expect(errorInfo(errorFromInfo({ ...info })).retryable).toBe(true);
});
