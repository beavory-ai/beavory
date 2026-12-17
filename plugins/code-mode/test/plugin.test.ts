import { Agent, AssistantMessage, Controller, createTool, HumanMessage, MessageCodec, stream as events, type JsonValue } from "@tessar/core";
import { AgentHarness } from "@tessar/core/testing";
import { expect, it } from "vitest";
import { z } from "zod";
import { CodeModePlugin, type CodeExecutor } from "../src/index.js";

const model = { providerId: "scripted", modelId: "test" };
const any = z.looseObject({});

const double = createTool({
  name: "double",
  description: "Double a number",
  schema: z.object({ n: z.number() }),
  execute: ({ n }) => n * 2,
});

function callRunCode(code: string) {
  return {
    response: {
      message: MessageCodec.encode(
        new AssistantMessage([{ type: "tool-call", toolCallId: "call-0", name: "run_code", arguments: { code } }]),
      ),
    },
  };
}

async function drive(plugin: CodeModePlugin, code: string, responses: JsonValue[] = []) {
  const harness = await AgentHarness.create({ modelScripts: [callRunCode(code), { text: "done" }], plugins: [plugin] });
  try {
    const thread = await harness.createThread();
    let stream = harness.admit({ kind: "input", threadId: thread.id, input: [MessageCodec.encode(new HumanMessage("go"))], model });
    let pending = 0;
    for (;;) {
      const collected = await harness.collect(stream);
      const interrupt = collected.find((e) => e.type === events.suspended)?.payload.interrupt;
      if (interrupt === undefined) break;
      stream = harness.agent.resume({ threadId: thread.id, interruptId: interrupt.id, value: responses[pending++]! });
    }
    const message = harness.provider.calls[1]!.messages.findLast((m) => m.role === "tool")!;
    return (message.content[0] as { data: unknown }).data;
  } finally {
    await harness.dispose();
  }
}

it("registers run_code on a Controller", async () => {
  const data = await drive(new CodeModePlugin({ tools: [double] }), "return await codemode.double({ n: 2 });");
  expect(data).toEqual({ result: 4, logs: [] });
});

it("fails a second instance with a registration conflict", async () => {
  const controller = new Controller({
    id: "twice",
    agent: new Agent({ id: "a", model }),
    plugins: [new CodeModePlugin({ tools: [double] }), new CodeModePlugin({ tools: [double] })],
  });
  await expect(controller.initialize()).rejects.toMatchObject({ code: "RegistrationConflict" });
  await controller.dispose();
});

it("fails when another tool is already named run_code", async () => {
  const other = createTool({ name: "run_code", description: "Other", schema: any, execute: () => 1 });
  const controller = new Controller({
    id: "clash",
    agent: new Agent({ id: "a", model }),
    plugins: [{ id: "other", setup: (tessar) => tessar.tools.register(other) }, new CodeModePlugin({ tools: [double] })],
  });
  await expect(controller.initialize()).rejects.toMatchObject({ code: "RegistrationConflict" });
  await controller.dispose();
});

it("validates options at construction", () => {
  expect(() => new CodeModePlugin({ tools: [] })).toThrowError(expect.objectContaining({ code: "InvalidConfiguration" }));
});

it("approves through the plugin", async () => {
  let reads = 0;
  const read = createTool({ name: "read", description: "Read", schema: any, execute: () => ++reads });
  const send = createTool({ name: "send", description: "Send", schema: any, execute: () => "ok" });
  const plugin = new CodeModePlugin({ tools: [read, send], requireApproval: ["send"] });
  const data = await drive(plugin, "const a = await codemode.read({}); await codemode.send({ a }); return a;", [{ approved: true }]);
  expect(data).toEqual({ result: 1, logs: [] });
  expect(reads).toBe(1);
});

it("says a suspending tool without resume cannot continue in a script", async () => {
  const ask = createTool({ name: "ask", description: "Ask", schema: any, execute: (_input, ctx) => ctx.suspend({ q: 1 }) });
  const data = await drive(new CodeModePlugin({ tools: [ask] }), "try { await codemode.ask({}); } catch (e) { return e.message; }");
  expect(data).toEqual({ result: expect.stringContaining("declares no resume"), logs: [] });
  expect(data).not.toEqual({ result: expect.stringContaining("needs CodeModePlugin"), logs: [] });
});

it("approves and replays with an in-process executor", async () => {
  let reads = 0;
  const sent: JsonValue[] = [];
  const read = createTool({ name: "read", description: "Read", schema: any, execute: () => ++reads });
  const send = createTool({ name: "send", description: "Send", schema: any, execute: (input) => { sent.push(input as JsonValue); return "ok"; } });
  // Ignores the code: calls read, then send with read's result, then returns it. Rejects with signal.reason on abort.
  const executor: CodeExecutor = {
    execute: (_code, fns, signal) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      (async () => {
        const a = await fns.read!({});
        await fns.send!({ a });
        return a;
      })().then((result) => resolve({ result, logs: [] }), reject);
    }),
  };
  const plugin = new CodeModePlugin({ tools: [read, send], requireApproval: ["send"], executor });
  const data = await drive(plugin, "ignored", [{ approved: true }]);
  expect(data).toEqual({ result: 1, logs: [] });
  expect(reads).toBe(1);
  expect(sent).toEqual([{ a: 1 }]);
});
