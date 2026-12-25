import { Agent, AssistantMessage, Controller, defineTool, HumanMessage, MessageCodec, stream as events, ToolSuspension, type JsonObject, type JsonValue, type Plugin } from "@beavory/core";
import { MockRuntime } from "../../../packages/core/src/testing/mock-runtime.js";
import type { Sandbox } from "@beavory/sandbox";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import type { CodeExecutor } from "../src/executor.js";
import { spawnNode } from "../src/host-process.js";
import { CodeModePlugin } from "../src/index.js";
import { createCallEffect } from "../src/journal.js";
import { buildRunCode, type CodeModeOptions } from "../src/run-code.js";

const model = { providerId: "mock", modelId: "test" };
const any = z.looseObject({});

const double = defineTool({
  name: "double",
  description: "Double a number",
  inputSchema: z.object({ n: z.number() }),
  execute: ({ n }) => n * 2,
});

function callRunCode(code: string, id = "call-0") {
  return {
    response: {
      message: MessageCodec.encode(
        new AssistantMessage([{ type: "tool-call", toolCallId: id, toolName: "codemode", arguments: { code } }]),
      ),
    },
  };
}

async function drive(plugin: Plugin, code: string, responses: JsonValue[] = [], options: { contextSchema?: z.ZodType; context?: JsonObject } = {}) {
  const harness = await MockRuntime.create({ modelScripts: [callRunCode(code), { text: "done" }], plugins: [plugin], contextSchema: options.contextSchema });
  try {
    const thread = await harness.createThread();
    const input = [MessageCodec.encode(new HumanMessage("go"))];
    let stream = harness.admit({ kind: "input", threadId: thread.id, input, model, ...(options.context ? { context: options.context } : {}) });
    let pending = 0;
    for (; ;) {
      const collected = await harness.collect(stream);
      const interrupt = collected.find((e) => e.type === events.suspended)?.payload.interrupt;
      if (!interrupt) break;
      stream = harness.agent.stream({ resume: { interrupt, value: responses[pending++]! } });
    }
    const message = harness.provider.calls[1]!.messages.findLast((m) => m.role === "tool")!;
    return (message.content[0] as { data: unknown }).data;
  } finally {
    await harness.dispose();
  }
}

it("registers codemode on a Controller", async () => {
  const data = await drive(new CodeModePlugin({ tools: { mail: [double] } }), "return await mail.double({ n: 2 });");
  expect(data).toEqual({ result: 4, logs: [] });
});

it("fails a second instance with a registration conflict", async () => {
  const controller = new Controller({
    id: "twice",
    agent: new Agent({ id: "a", model }),
    plugins: [new CodeModePlugin({ tools: { mail: [double] } }), new CodeModePlugin({ tools: { mail: [double] } })],
  });
  await expect(controller.initialize()).rejects.toMatchObject({ code: "RegistrationConflict" });
  await controller.dispose();
});

it("fails when another tool is already named codemode", async () => {
  const other = defineTool({ name: "codemode", description: "Other", inputSchema: any, execute: () => 1 });
  const controller = new Controller({
    id: "clash",
    agent: new Agent({ id: "a", model }),
    plugins: [{ id: "other", setup: (beavory) => beavory.tools.register(other) }, new CodeModePlugin({ tools: { mail: [double] } })],
  });
  await expect(controller.initialize()).rejects.toMatchObject({ code: "RegistrationConflict" });
  await controller.dispose();
});

it("validates options at construction", () => {
  expect(() => new CodeModePlugin({ tools: {} })).toThrowError(expect.objectContaining({ code: "InvalidConfiguration" }));
});

it("approves through the plugin", async () => {
  let reads = 0;
  const read = defineTool({ name: "read", description: "Read", inputSchema: any, execute: () => ++reads });
  const send = defineTool({ name: "send", description: "Send", inputSchema: any, execute: () => "ok" });
  const plugin = new CodeModePlugin({ tools: { mail: [read, send] }, requireApproval: ["mail.send"] });
  const data = await drive(plugin, "const a = await mail.read({}); await mail.send({ a }); return a;", [{ approved: true }]);
  expect(data).toEqual({ result: 1, logs: [] });
  expect(reads).toBe(1);
});

it("gives an inner tool the execution context parsed by its contextSchema", async () => {
  const who = defineTool({
    name: "who",
    description: "Who",
    inputSchema: any,
    contextSchema: z.object({ tenantId: z.string(), plan: z.string().default("free") }),
    execute: (_input, ctx) => ctx.context,
  });
  const plugin = () => new CodeModePlugin({ tools: { t: [who] } });
  const code = "return await t.who({});";
  const expected = { result: { tenantId: "t1", plan: "free" }, logs: [] };
  // With and without an Agent contextSchema: codemode's own contextSchema accepts either context.
  expect(await drive(plugin(), code, [], { contextSchema: z.object({ tenantId: z.string() }), context: { tenantId: "t1" } })).toEqual(expected);
  expect(await drive(plugin(), code, [], { context: { tenantId: "t1" } })).toEqual(expected);
});

it("fails the inner call whose contextSchema rejects the execution context with InvalidData", async () => {
  const region = defineTool({ name: "region", description: "Region", inputSchema: any, contextSchema: z.object({ region: z.string() }), execute: (_input, ctx) => ctx.context.region });
  const code = "try { return await t.region({}); } catch (e) { return e.name + ': ' + e.message; }";
  // Inner tools are not registry tools, so admission does not check them; the call does.
  const data = await drive(new CodeModePlugin({ tools: { t: [region, double] } }), code);
  expect(data).toMatchObject({ result: expect.stringMatching(/^InvalidData: context does not match/) });
});

// A suspension built by hand bypasses ctx.suspend, which a tool without responseSchema does not have.
const handBuilt = defineTool({ name: "ask", description: "Ask", inputSchema: any, execute: () => new ToolSuspension({ q: 1 }) });

it("fails a suspension from a tool without responseSchema in a script", async () => {
  const data = await drive(new CodeModePlugin({ tools: { mail: [handBuilt] } }), "try { await mail.ask({}); } catch (e) { return e.name; }");
  expect(data).toEqual({ result: "InvalidConfiguration", logs: [] });
});

it("fails a suspension from a tool without responseSchema in a journaled script", async () => {
  // The approval makes the run journaled.
  const plugin = new CodeModePlugin({ tools: { mail: [handBuilt, double] }, requireApproval: ["mail.double"] });
  const data = await drive(plugin, "try { return await mail.ask({}); } catch (e) { return e.name; }", ["accepted anyway"]);
  expect(data).toEqual({ result: "InvalidConfiguration", logs: [] });
});

it("approves and replays with an in-process executor", async () => {
  let reads = 0;
  const sent: JsonValue[] = [];
  const read = defineTool({ name: "read", description: "Read", inputSchema: any, execute: () => ++reads });
  const send = defineTool({ name: "send", description: "Send", inputSchema: any, execute: (input) => { sent.push(input as JsonValue); return "ok"; } });
  // Ignores the code: calls read, then send with read's result, then returns it. Rejects with signal.reason on abort.
  const executor: CodeExecutor = {
    execute: (_code, fns, signal) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      (async () => {
        const a = await fns["mail.read"]!({});
        await fns["mail.send"]!({ a });
        return a;
      })().then((result) => resolve({ result, logs: [] }), reject);
    }),
  };
  const options: CodeModeOptions = { tools: { mail: [read, send] }, requireApproval: ["mail.send"] };
  // CodeModePlugin's setup, with the test's executor in place of the Node child.
  const plugin: Plugin = {
    id: "code-mode",
    setup: (beavory) => {
      const journal = createCallEffect();
      beavory.effects.register(journal.effect);
      beavory.tools.register(buildRunCode(options, journal, executor));
    },
  };
  const data = await drive(plugin, "ignored", [{ approved: true }]);
  expect(data).toEqual({ result: 1, logs: [] });
  expect(reads).toBe(1);
  expect(sent).toEqual([{ a: 1 }]);
});

/** A sandbox that runs node on the host, as LocalSandbox would. */
function hostSandbox(): Sandbox & { start: ReturnType<typeof vi.fn> } {
  return {
    isolation: "process",
    location: "local",
    root: ".",
    hostRoot: ".",
    start: vi.fn(async () => { }),
    close: async () => { },
    spawn: async (_file, options) => spawnNode([...options!.args!]),
  };
}

it("starts the sandbox once in setup", async () => {
  const sandbox = hostSandbox();
  const data = await drive(new CodeModePlugin({ tools: { mail: [double] }, sandbox }), "return await mail.double({ n: 2 });");
  expect(data).toEqual({ result: 4, logs: [] });
  expect(sandbox.start).toHaveBeenCalledTimes(1);
});

it("runs the next script after a child exhausts its heap in the sandbox", async () => {
  const codes = ["const a = []; while (true) a.push(new Array(1e6).fill(1));", "return 1 + 1;"];
  const harness = await MockRuntime.create({
    modelScripts: [...codes.map((code, n) => callRunCode(code, `call-${n}`)), { text: "done" }],
    plugins: [new CodeModePlugin({ tools: { mail: [double] }, sandbox: hostSandbox() })],
  });
  try {
    const thread = await harness.createThread();
    await harness.collect(harness.admit({ kind: "input", threadId: thread.id, input: [MessageCodec.encode(new HumanMessage("go"))], model }));
    const [crashed, next] = [1, 2].map((call) => harness.provider.calls[call]!.messages.findLast((m) => m.role === "tool")!);
    // Core reports a thrown tool error by its message; CodeExecutorExited's names the exit.
    expect(JSON.stringify(crashed!.content)).toContain("code executor exited unexpectedly");
    expect((next!.content[0] as { data: unknown }).data).toEqual({ result: 2, logs: [] });
  } finally {
    await harness.dispose();
  }
}, 30_000);
