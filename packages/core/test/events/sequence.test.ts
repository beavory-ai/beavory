import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import { Agent, AssistantMessage, Controller, MessageCodec, defineTool, type Agent as AgentType, type Stream } from "../../src/index.js";
import { MockModel } from "../../src/testing/mock-model.js";

async function collect(stream: Stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

it("orders the events of one handle, and a resume starts at 1 again on a new handle", async () => {
  const ask = defineTool({
    name: "ask", description: "Ask", inputSchema: z.object({}), responseSchema: z.string(), payloadSchema: z.json(),
    execute: (_input, context) => context.suspend({ question: "Choose" }),
  });
  const call = { type: "tool-call" as const, toolName: "ask", toolCallId: "call", arguments: {} };
  const model = new MockModel([{ response: { message: MessageCodec.encode(new AssistantMessage([call])) } }, { text: "done" }]);
  const agent: AgentType = new Agent({ id: randomUUID(), model, tools: { ask } });
  try {
    const first = agent.stream("ask");
    const firstEvents = await collect(first);
    const interrupt = firstEvents.find((event) => event.type === "stream.suspended")!.payload.interrupt!;
    const resumedEvents = await collect(agent.stream({ resume: { interrupt, value: "chosen" } }));
    for (const events of [firstEvents, resumedEvents]) {
      expect(events.length).toBeGreaterThan(2);
      // Counted per handle across every event context: never decreasing, but a stream skips numbers and
      // state.changed shares the number of the event that caused it.
      const sequences = events.map((event) => event.sequence!);
      expect(sequences.every((sequence, index) => index === 0 || sequence >= sequences[index - 1]!)).toBe(true);
      expect(new Set(sequences).size).toBeLessThan(sequences.length);
      events.forEach((event, index) => {
        if (event.type === "state.changed") expect(event.sequence).toBe(events[index - 1]!.sequence);
      });
      expect(events.some((event) => event.type === "state.changed")).toBe(true);
      expect(new Set(events.map((event) => event.handleId)).size).toBe(1);
    }
    expect(firstEvents[0]!.handleId).not.toBe(resumedEvents[0]!.handleId);
    expect(resumedEvents[0]!.sequence).toBe(1);
  } finally { await agent.shutdown(); }
});

it("counts a Session's own events separately from any handle, without a handleId", async () => {
  const agent = new Agent({ id: randomUUID(), model: new MockModel([{ text: "done" }]) });
  const controller = new Controller({ id: randomUUID(), agent });
  try {
    await controller.initialize();
    const session = await controller.createSession();
    const seen: { handleId?: string; sequence?: number }[] = [];
    session.subscribe("thread.started", (event) => { seen.push(event); });
    session.subscribe("session.closed", (event) => { seen.push(event); });
    await session.thread.create();
    await session.close();
    expect(seen).toHaveLength(2);
    expect(seen.every((event) => event.handleId === undefined)).toBe(true);
    expect(seen[1]!.sequence).toBeGreaterThan(seen[0]!.sequence!);
  } finally { await controller.dispose(); }
});
