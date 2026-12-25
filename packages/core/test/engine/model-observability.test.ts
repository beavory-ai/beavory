import { expect, it } from "vitest";
import { z } from "zod";
import { MockRuntime } from "../../src/testing/mock-runtime.js";
import { AssistantMessage, HumanMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { defineTool } from "../../src/tools/tool.js";
import { buildInstruction } from "../../src/instructions/instruction.js";
import type { StreamEvent } from "../../src/events/definition.js";

it.each(["primary", "auxiliary"] as const)("records %s cancellation when an adapter returns silently after abort", async purpose => {
  let active: import("../../src/agent.js").Stream;
  const h = await MockRuntime.create({
    plugins: [{
      id: "cancel-silent", setup(beavory) {
        beavory.hook("model.start", event => { if (event.payload.purpose === purpose) active.abort("cancel"); });
        beavory.hook("turn.decision", async (_event, ctx) => {
          for await (const _ of ctx.models.stream({ model: { providerId: "mock", modelId: "test" }, instructions: buildInstruction([]), messages: [], tools: [] })) { }
        });
      }
    }]
  });
  h.provider.stream = async function* (_request, context) {
    if (context.signal.aborted) return;
    yield { type: "response", response: { message: MessageCodec.encode(new AssistantMessage("done")) } };
  };
  try {
    active = h.agent.stream("go");
    const events = await h.collect(active);
    const record = (await h.records(active.id!)).attempts.find(attempt => attempt.purpose === purpose)!;
    expect(record.status).toBe("cancelled");
    expect(events.find(event => event.type === "model.error" && event.payload.attemptId === record.id)).toBeDefined();
  } finally { await h.dispose(); }
});

it.each(["primary", "auxiliary"] as const)("records %s model cancellation consistently", async purpose => {
  let stream: import("../../src/agent.js").Stream;
  const h = await MockRuntime.create({
    modelScripts: [{ text: "primary" }, { text: "helper" }], plugins: [{
      id: "abort", setup(beavory) {
        beavory.hook("model.start", event => { if (event.payload.purpose === purpose) stream.abort("cancel"); });
        beavory.hook("turn.decision", async (_event, ctx) => {
          const model = { providerId: "mock", modelId: "test" };
          for await (const _chunk of ctx.models.stream({ model, instructions: buildInstruction([]), messages: [], tools: [] })) { }
        });
      }
    }]
  });
  try {
    stream = h.agent.stream("go");
    await h.collect(stream).catch(() => { });
    const records = await h.records(stream.id!);
    expect(records.stream.status).toBe("cancelled");
    expect(records.attempts.find(attempt => attempt.purpose === purpose)!.status).toBe("cancelled");
  } finally { await h.dispose(); }
});

it("correlates primary and concurrent auxiliary lifecycle events with their exact inputs and parent tools", async () => {
  const model = { providerId: "mock", modelId: "test" };
  const helper = defineTool({
    name: "helper", description: "Run an auxiliary model", inputSchema: z.object({ task: z.string() }),
    execute: async ({ task }, context) => {
      for await (const _ of context.models.stream({ model, instructions: buildInstruction([{ id: "task", content: task }]), messages: [], tools: [] })) { /* Consume the complete auxiliary response. */ }
      return "done";
    },
  });
  const harness = await MockRuntime.create({
    tools: { helper },
    modelScripts: [
      {
        response: {
          message: MessageCodec.encode(new AssistantMessage([
            { type: "tool-call", toolCallId: "a", toolName: "helper", arguments: { task: "first" } },
            { type: "tool-call", toolCallId: "b", toolName: "helper", arguments: { task: "second" } },
          ]))
        }
      },
      { text: "private first", usage: { inputTokens: 3, outputTokens: 1 } },
      { text: "private second", usage: { inputTokens: 4, outputTokens: 2 } },
      { text: "public answer" },
    ],
  });
  try {
    const thread = await harness.createThread();
    const stream = harness.admit({
      kind: "input", threadId: thread.id,
      input: [MessageCodec.encode(new HumanMessage("go"))], model
    });
    const events = await harness.collect(stream);
    const records = await harness.records(stream.id!);
    const starts = events.filter(event => event.type === "model.start");
    expect(starts).toHaveLength(4);
    expect(starts.map(event => event.payload.attemptId).sort()).toEqual(records.attempts.map(attempt => attempt.id).sort());
    for (const event of starts) {
      const record = records.attempts.find(attempt => attempt.id === event.payload.attemptId)!;
      expect(event.payload).toMatchObject({ purpose: record.purpose, parentToolExecutionId: record.parentToolExecutionId, startedAt: record.startedAt });
      expect(event.payload.request).toEqual(harness.provider.calls[records.attempts.indexOf(record)]);
      expect(events.some(end => end.type === "model.end" && end.payload.attemptId === record.id)).toBe(true);
      expect(events.find(end => end.type === "model.end" && end.payload.attemptId === record.id)!.payload).toMatchObject({ startedAt: record.startedAt, endedAt: record.endedAt });
    }
    const deltas = events.filter(event => event.type === "text.delta");
    expect(deltas.filter(event => event.payload.purpose === "auxiliary").map(event => event.payload.delta)).toContain("private first");
    expect(events.filter(event => event.type === "model.usage")).toHaveLength(4);
    expect(events.filter(event => event.type === "state.changed").at(-1)?.payload.state.messages
      .flatMap(message => message.content).filter(part => part.type === "text").map(part => part.text)).toContain("public answer");
  } finally {
    await harness.dispose();
  }
});

it("reports auxiliary errors without turning a caught helper failure into a conversation error", async () => {
  const events: StreamEvent[] = [];
  const model = { providerId: "mock", modelId: "test" };
  const harness = await MockRuntime.create({
    modelScripts: [{ text: "public answer" }, { error: Error("helper failed") }],
    plugins: [{
      id: "helper", setup(beavory) {
        beavory.hook("turn.decision", async (_event, context) => {
          try {
            for await (const _ of context.models.stream({ model, instructions: buildInstruction([]), messages: [], tools: [] })) { }
          } catch { /* The plugin deliberately handles its auxiliary failure. */ }
        });
      }
    }],
  });
  try {
    const thread = await harness.createThread();
    const stream = harness.admit({ kind: "input", threadId: thread.id, input: [MessageCodec.encode(new HumanMessage("go"))], model });
    events.push(...await harness.collect(stream));
    const failure = events.find(event => event.type === "model.error");
    expect(failure?.payload).toMatchObject({ purpose: "auxiliary", error: { message: "helper failed" } });
    const attempt = (await harness.records(stream.id!)).attempts.find((record) => record.purpose === "auxiliary")!;
    expect(failure!.payload).toMatchObject({ startedAt: attempt.startedAt, endedAt: attempt.endedAt });
    const states = events.filter(event => event.type === "state.changed").map(event => event.payload.state);
    expect(states.every(state => state.error === null)).toBe(true);
    expect(states.at(-1)?.status).toBe("completed");
  } finally {
    await harness.dispose();
  }
});
