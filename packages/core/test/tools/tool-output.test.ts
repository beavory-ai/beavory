import { expect, it } from "vitest";
import { z } from "zod";
import { tool as toolHooks } from "../../src/events/type.js";
import { BeavoryError } from "../../src/errors.js";
import { AssistantMessage, HumanMessage, ToolMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import { MockRuntime } from "../../src/testing/mock-runtime.js";
import { defineTool, type Tool } from "../../src/tools/tool.js";

const CALL = { type: "tool-call", toolName: "t", toolCallId: "call", arguments: {} } as const;
const callScript = { response: { message: MessageCodec.encode(new AssistantMessage([CALL])) } };

async function run(tool: Tool, backend = createMemoryBackend()) {
  const harness = await MockRuntime.create({ backend, tools: { t: tool }, modelScripts: [callScript, { text: "done" }] });
  const thread = await harness.createThread();
  const stream = harness.admit({
    kind: "input", threadId: thread.id, model: harness.provider.ref,
    input: [MessageCodec.encode(new HumanMessage("go"))],
  });
  const events = await harness.collect(stream);
  const end = events.find((event) => event.type === toolHooks.end)!.payload as { output: unknown; error: unknown };
  const states = events.filter((event) => event.type === "state.changed");
  const state = states.at(-1)!.payload.state;
  const records = await harness.records(stream.id!);
  return { harness, thread, end, state, record: records.tools[0]! };
}

it("stores the parsed output", async () => {
  const { harness, end, state, record } = await run(defineTool({
    name: "t", description: "d", inputSchema: z.object({}),
    outputSchema: z.object({ n: z.number().default(1) }),
    execute: async () => ({}),
  }));
  try {
    expect(record.output).toEqual({ n: 1 });
    expect(state.tools[0]!.output).toEqual({ n: 1 });
    expect(end.output).toEqual({ n: 1 });
  } finally {
    await harness.dispose();
  }
});

it("stores the JSON value without outputSchema", async () => {
  const value = await run(defineTool({
    name: "t", description: "d", inputSchema: z.object({}), execute: async () => ({ a: 1 }),
  }));
  try {
    expect(value.record.output).toEqual({ a: 1 });
  } finally {
    await value.harness.dispose();
  }
  const message = await run(defineTool({
    name: "t", description: "d", inputSchema: z.object({}), execute: async () => new ToolMessage("x"),
  }));
  try {
    expect(message.record.output).toBeNull();
    expect(message.end.output).toBeNull();
  } finally {
    await message.harness.dispose();
  }
});

it("reports outputSchema mismatches as InvalidData", async () => {
  const { harness, end, record } = await run(defineTool({
    name: "t", description: "d", inputSchema: z.object({}),
    outputSchema: z.object({ n: z.number() }),
    execute: () => ({ n: "x" }) as never,
  }));
  try {
    expect(end.error).toMatchObject({ code: "InvalidData", details: { target: "toolOutput", tool: "t" } });
    expect(end.output).toBeNull();
    expect(record).toMatchObject({ status: "failed", output: null });
  } finally {
    await harness.dispose();
  }
});

it.each([
  [{ n: "bad" }, "failed", null],
  [{ n: 2 }, "succeeded", { n: 2 }],
] as const)("checks reconcile output %j against outputSchema", async (output, status, stored) => {
  let calls = 0;
  const harness = await MockRuntime.create({
    tools: {
      t: defineTool({
        name: "t", description: "d", inputSchema: z.object({}),
        outputSchema: z.object({ n: z.number() }),
        execute: async () => {
          calls++;
          throw new BeavoryError("StorageUnavailable", "ack lost");
        },
        recovery: {
          idempotencyKey: (_input, { id }) => id,
          reconcile: async () => ({ status: "completed", output: output as never }),
        },
      }),
    },
    modelScripts: [callScript, { text: "done" }],
  });
  try {
    const thread = await harness.createThread();
    const stream = harness.admit({
      kind: "input", threadId: thread.id, model: harness.provider.ref,
      input: [MessageCodec.encode(new HumanMessage("go"))],
    });
    await harness.collect(stream);
    const events = await harness.collect(harness.admit({ kind: "recover", threadId: thread.id, streamId: stream.id! }));
    const end = events.find((event) => event.type === toolHooks.end)!.payload as { error: unknown; output: unknown };
    const record = (await harness.records(stream.id!)).tools[0]!;
    expect(calls).toBe(1);
    expect(record).toMatchObject({ status, output: stored });
    if (status === "failed")
      expect(record.error).toMatchObject({ code: "InvalidData", details: { target: "toolOutput", tool: "t" } });
    expect(end.output).toEqual(stored);
  } finally {
    await harness.dispose();
  }
});

it("restores output into a restored Session", async () => {
  const memory = createMemoryBackend();
  // Disposing a runtime closes its backend; keep the data open for the restart.
  const backend = { ...memory, close: async () => { } } as typeof memory;
  const tools = () => ({
    a: defineTool({ name: "a", description: "d", inputSchema: z.object({}), execute: async () => ({ a: 1 }) }),
    b: defineTool({
      name: "b", description: "d", inputSchema: z.object({}), responseSchema: z.string(),
      execute: (_input, context) => context.suspend(), resume: (response) => response,
    }),
  });
  const first = await MockRuntime.create({
    backend,
    tools: tools(),
    modelScripts: [{
      response: {
        message: MessageCodec.encode(new AssistantMessage([
          { type: "tool-call", toolName: "a", toolCallId: "call-a", arguments: {} },
          { type: "tool-call", toolName: "b", toolCallId: "call-b", arguments: {} },
        ]))
      }
    }],
  });
  let threadId: string;
  try {
    const thread = await first.createThread();
    threadId = thread.id;
    await first.collect(first.admit({
      kind: "input", threadId, model: first.provider.ref,
      input: [MessageCodec.encode(new HumanMessage("go"))],
    }));
  } finally {
    await first.dispose();
  }
  // A restart: a new runtime over the same backend.
  const harness = await MockRuntime.create({ backend, tools: tools() });
  try {
    const session = await harness.controller.createSession();
    await session.thread.switch(threadId);
    const outputs = Object.fromEntries(session.state.get().tools.map((tool) => [tool.toolName, tool.output]));
    expect(outputs).toEqual({ a: { a: 1 }, b: null });
  } finally {
    await harness.dispose();
    await memory.close();
  }
});
