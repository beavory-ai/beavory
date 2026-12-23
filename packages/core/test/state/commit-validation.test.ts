import { expect, it, vi } from "vitest";
import { immutable } from "../../src/helpers/json.js";
import { HumanMessage, MessageCodec, type MessageData } from "../../src/index.js";
import { validateBatch, validateMessageHistory } from "../../src/state/commit.js";
import { initialBatch } from "../../src/testing/storage-conformance.js";

function batch(messages: readonly MessageData[]) {
  const value = initialBatch();
  value.messages = { keep: 0, append: messages, openToolCalls: false };
  return value;
}

it("validates proven message snapshots without constructing and cloning Messages", () => {
  const value = batch([MessageCodec.encode(new HumanMessage("history", {
    id: "first", metadata: { tags: ["project"] }, providerState: { signature: "opaque" },
  }))]);
  const clone = vi.spyOn(globalThis, "structuredClone");
  try {
    validateBatch(value);
    expect(clone).not.toHaveBeenCalled();
    expect(value.messages.append[0]!.content).toEqual([{ type: "text", text: "history" }]);
  } finally { clone.mockRestore(); }
});

it("still validates schema, roles and content semantics in proven JSON snapshots", () => {
  const message = MessageCodec.encode(new HumanMessage("valid", { id: "message" }));
  for (const [patch, code] of [
    [{ schemaVersion: 99 }, "SchemaIncompatible"], [{ id: "" }, "InvalidMessage"],
    [{ role: "unknown" }, "InvalidMessage"], [{ role: "tool" }, "InvalidMessage"],
    [{ content: [{ type: "unknown" }] }, "InvalidMessage"],
    [{ content: [{ type: "text", text: 1 }] }, "InvalidMessage"],
    [{ content: [{ type: "text", text: "x", metadata: [] }] }, "InvalidMessage"],
    [{ content: [{ type: "tool-call", toolCallId: "c", toolName: "work", arguments: [] }] }, "InvalidMessage"],
    [{ content: [{ type: "data" }] }, "InvalidMessage"],
    [{ content: [{ type: "file", mediaType: "", data: "x" }] }, "InvalidMessage"],
  ] as const) {
    const invalid = immutable({ ...message, ...patch });
    expect(() => validateBatch(batch([invalid as never]))).toThrowError(expect.objectContaining({ code }));
  }
});

it("preserves string normalization and unusual array clone errors", () => {
  const message = MessageCodec.encode(new HumanMessage("valid", { id: "message" }));
  for (const string of [{ ...message, content: "text" }, immutable({ ...message, content: "text" })])
    expect(() => validateBatch(batch([string as never]))).not.toThrow();
  const parts = [{ type: "text" as const, text: "x" }];
  Object.assign(parts, { extra: () => { } });
  expect(() => validateBatch(batch([{ ...message, content: parts }]))).toThrowError(expect.objectContaining({ name: "DataCloneError" }));
});

it("keeps cross-message identity and tool-call validation for frozen inputs", () => {
  const message = MessageCodec.encode(new HumanMessage("valid", { id: "same" }));
  const invalid = expect.objectContaining({ code: "InvalidMessage" });
  expect(() => validateBatch(batch([message, message]))).toThrowError(invalid);
  expect(() => validateMessageHistory([message, message], "MessageCommitted")).toThrowError(invalid);
  const call = immutable({
    schemaVersion: 1, id: "call", role: "assistant", content: [
      { type: "tool-call", toolCallId: "c", toolName: "work", arguments: {} },
    ]
  });
  expect(() => validateMessageHistory([call as never], "MessageCommitted")).not.toThrow();
  expect(() => validateMessageHistory([call as never], "Terminal")).toThrowError(invalid);
  const unmatched = immutable({ schemaVersion: 1, id: "result", role: "tool", toolCallId: "absent", content: [] });
  expect(() => validateMessageHistory([unmatched as never], "MessageCommitted")).toThrowError(invalid);
});

it("refuses a batch without the open tool call flag", () => {
  const { keep, append } = initialBatch().messages;
  for (const messages of [{ keep, append }, { keep, append, openToolCalls: 1 }])
    expect(() => validateBatch({ ...initialBatch(), messages: messages as never })).toThrowError(expect.objectContaining({ code: "CommitConflict" }));
});

it("rejects records repeated within a kind and accepts the same id under two kinds", () => {
  const entry = (kind: "streams" | "turns") => ({ kind, id: "same", threadId: "t1", data: { id: "same" } }) as never;
  const value = { ...initialBatch(), records: [entry("streams"), entry("streams")] };
  expect(() => validateBatch(value)).toThrowError(expect.objectContaining({
    code: "InvalidData",
    details: { target: "record", issues: ["records.1.id: expected an id unique within its kind"] },
  }));
  expect(() => validateBatch({ ...initialBatch(), records: [entry("streams"), entry("turns")] })).not.toThrow();
});

it("names the record, plugin state or metadata that holds unstorable text", () => {
  const issue = "expected text without U+0000 or lone surrogates";
  const stream = { kind: "streams", id: "s", threadId: "t1", data: { id: "s", note: "a\u0000b" } } as never;
  expect(() => validateBatch({ ...initialBatch(), records: [stream] })).toThrowError(expect.objectContaining({
    code: "InvalidData", details: { target: "record", issues: [`records.0.data: ${issue}`] },
  }));
  const withState = initialBatch();
  withState.checkpoint.state.pluginStates = [{
    pluginId: "p", namespace: "notes", ownerType: "thread", ownerId: "t1", version: 1, revision: 1, data: "\ud800",
  }];
  expect(() => validateBatch(withState)).toThrowError(expect.objectContaining({
    code: "InvalidData", details: { target: "state", namespace: "notes", issues: [`value: ${issue}`] },
  }));
  const withMetadata = initialBatch();
  withMetadata.checkpoint.state.metadata = { title: "a\u0000b" };
  expect(() => validateBatch(withMetadata)).toThrowError(expect.objectContaining({
    code: "InvalidData", details: { target: "metadata", issues: [`value: ${issue}`] },
  }));
});

it("names unstorable text outside the checked fields, and in a message, by its code alone", () => {
  for (const patch of [{ commitId: "a\u0000b" }, { records: [{ kind: "streams", id: "\ud800", threadId: "t1", data: {} } as never] }])
    expect(() => validateBatch({ ...initialBatch(), ...patch })).toThrowError(expect.objectContaining({ code: "InvalidData", details: undefined }));
  const state = initialBatch();
  state.checkpoint.state.pluginStates = [{ pluginId: "\ud800", namespace: "n", ownerType: "thread", ownerId: "t1", version: 1, revision: 1, data: null }];
  expect(() => validateBatch(state)).toThrowError(expect.objectContaining({ code: "InvalidData", details: undefined }));
  for (const text of ["a\u0000b", "\ud800"])
    expect(() => validateBatch(batch([MessageCodec.encode(new HumanMessage(text))])))
      .toThrowError(expect.objectContaining({ code: "InvalidMessage", details: undefined }));
});

it("refuses a keep that is not a count", () => {
  for (const keep of [-1, 0.5])
    expect(() => validateBatch({ ...initialBatch(), messages: { keep, append: [], openToolCalls: false } })).toThrowError(expect.objectContaining({ code: "CommitConflict" }));
});

it("checks the content of a proven message once and of an unproven one every time", () => {
  const read = vi.spyOn(String.prototype, "isWellFormed");
  const checks = (message: MessageData) => {
    read.mockClear();
    validateMessageHistory([message], "MessageCommitted");
    return read.mock.contexts.filter((text) => String(text) === "once").length;
  };
  try {
    const proven = MessageCodec.encode(new HumanMessage("once"));
    expect([checks(proven), checks(proven)]).toEqual([1, 0]);
    const loose = { ...proven, content: [{ type: "text" as const, text: "once" }] };
    expect([checks(loose), checks(loose)]).toEqual([1, 1]);
    loose.content[0]!.text = "a\u0000b";
    expect(() => validateMessageHistory([loose], "MessageCommitted")).toThrowError(expect.objectContaining({ code: "InvalidMessage" }));
  } finally { read.mockRestore(); }
});

it("checks each string of a batch once, also when the backend validates the same snapshot again", () => {
  const value = initialBatch();
  value.messages = { keep: 0, append: [MessageCodec.encode(new HumanMessage("text-message"))], openToolCalls: false };
  value.checkpoint.state.metadata = { note: "text-metadata" };
  value.checkpoint.state.pluginStates = [{ pluginId: "p", namespace: "n", ownerType: "thread", ownerId: "t1", version: 1, revision: 1, data: "text-state" }];
  value.records = [{ kind: "streams", id: "s", threadId: "t1", data: { id: "s", note: "text-record" } } as never];
  const snapshot = immutable(value);
  const read = vi.spyOn(String.prototype, "isWellFormed");
  try {
    validateBatch(snapshot);
    validateBatch(snapshot);
    const seen = read.mock.contexts.map(String).filter((text) => text.startsWith("text-"));
    expect(seen.sort()).toEqual(["text-message", "text-metadata", "text-record", "text-state"]);
  } finally { read.mockRestore(); }
});
