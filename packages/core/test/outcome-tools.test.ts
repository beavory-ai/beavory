import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  Agent, AssistantMessage, Controller, MessageCodec, createMemoryBackend, createTool, stateChanged, stream as streamEvents, tool as toolEvents,
  type ContentPart, type Plugin, type StreamEvent,
} from "../src/index.js";
import { MockModel, type MockModelScript } from "../src/testing/mock-model.js";

const lookup = createTool({
  name: "lookup",
  description: "Look up an order",
  inputSchema: z.object({ orderId: z.string() }),
  outputSchema: z.object({ total: z.number() }),
  progressSchema: z.string(),
  execute: (_input, context) => {
    context.progress("reading");
    return { total: 40 };
  },
});
const broken = createTool({
  name: "broken",
  description: "Always fails",
  inputSchema: z.object({}),
  execute: () => { throw new Error("carrier offline"); },
});
const approve = createTool({
  name: "approve",
  description: "Ask a person",
  inputSchema: z.object({ amount: z.number() }),
  responseSchema: z.object({ ok: z.boolean() }),
  execute: (_input, context) => context.suspend(),
  resume: ({ ok }) => (ok ? "approved" : "rejected"),
});
const tools = { lookup, broken, approve };

function reply(...content: ContentPart[]): MockModelScript {
  return { response: { message: MessageCodec.encode(new AssistantMessage(content)) } };
}
function call(toolName: string, toolCallId: string, args: Record<string, string | number> = {}): ContentPart {
  return { type: "tool-call", toolName, toolCallId, arguments: args };
}
async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
/** The final state's tools and the outcome's, without the live-only `progress`. */
function finalTools(events: readonly StreamEvent[]) {
  const state = events.findLast((event) => event.type === stateChanged);
  const end = events.findLast((event) => event.type === streamEvents.end || event.type === streamEvents.suspended);
  if (state?.type !== stateChanged || (end?.type !== streamEvents.end && end?.type !== streamEvents.suspended))
    throw new Error("No final state or outcome");
  return { state: state.payload.state.tools.map((tool) => ({ ...tool, progress: null })), outcome: end.payload.tools };
}

describe("an outcome's text and tools", () => {
  it("a plain answer has its text and no tools", async () => {
    const agent = new Agent({ id: "plain", model: new MockModel([reply({ type: "text", text: "Hello, " }, { type: "text", text: "Ann." })]) });
    expect(await agent.generate("hi")).toMatchObject({ status: "completed", text: "Hello, Ann.", tools: [] });
    await agent.shutdown();
  });

  it("text is the last assistant message, and tools lists every tool run with its arguments and result", async () => {
    const agent = new Agent({
      id: "support", tools, model: new MockModel([
        reply({ type: "text", text: "Let me look." }, call("lookup", "a", { orderId: "A-1" }), call("broken", "b")),
        reply(call("lookup", "c", { orderId: "A-2" })),
        { text: "The total is 40." },
      ]),
    });
    const events = await collect(agent.stream("hi"));
    const end = events.findLast((event) => event.type === streamEvents.end);
    if (end?.type !== streamEvents.end) throw new Error("No outcome");
    expect(end.payload.text).toBe("The total is 40.");
    const started = events.flatMap((event) => (event.type === toolEvents.start ? [event.payload.toolExecutionId] : []));
    expect(end.payload.tools).toMatchObject([
      { id: started[0], toolCallId: "a", toolName: "lookup", arguments: { orderId: "A-1" }, status: "succeeded", output: { total: 40 }, result: { role: "tool" }, error: null },
      { id: started[1], toolCallId: "b", toolName: "broken", arguments: {}, status: "failed", output: null, error: { message: "carrier offline" } },
      { id: started[2], toolCallId: "c", toolName: "lookup", arguments: { orderId: "A-2" }, status: "succeeded", output: { total: 40 } },
    ]);
    expect(Object.isFrozen(end.payload.tools[0])).toBe(true);
    const running = events.find((event) => event.type === stateChanged && event.payload.state.tools.length > 0);
    expect(running?.type === stateChanged && running.payload.state.tools[0]).toMatchObject({ status: "running", arguments: { orderId: "A-1" } });
    expect(events.findLast((event) => event.type === stateChanged)).toMatchObject({ payload: { state: { tools: [{ progress: "reading" }, {}, {}] } } });
    const final = finalTools(events);
    expect(final.state).toEqual(final.outcome);
    await agent.shutdown();
  });

  it("a waiting tool is listed as suspended and keeps its id through the resume", async () => {
    const agent = new Agent({
      id: "refund", tools, model: new MockModel([
        reply(call("lookup", "a", { orderId: "A-1" }), call("approve", "b", { amount: 40 })),
        { text: "Refunded." },
      ]),
    });
    const suspended = await agent.generate("refund");
    expect(suspended).toMatchObject({
      status: "suspended", text: "",
      tools: [{ toolName: "lookup", status: "succeeded" }, { toolName: "approve", arguments: { amount: 40 }, status: "suspended", output: null, result: null }],
    });
    const interrupt = suspended.interrupt;
    if (interrupt?.definitionId !== "approve") throw new Error("Expected the approve interrupt");
    const events = await collect(agent.stream({ resume: { interrupt, value: { ok: true } } }));
    const final = finalTools(events);
    expect(final.outcome).toMatchObject([{ toolName: "lookup", status: "succeeded" }, { toolName: "approve", arguments: { amount: 40 }, status: "succeeded", output: "approved" }]);
    expect(final.outcome.map((tool) => tool.id)).toEqual(suspended.tools.map((tool) => tool.id));
    expect(final.state).toEqual(final.outcome);
    await agent.shutdown();
  });

  it("tools stay in the order the model called them after a resume", async () => {
    const orders = ["A-1", "A-2", "A-3", "A-4", "A-5", "A-6"];
    const agent = new Agent({
      id: "order", tools, model: new MockModel([
        ...orders.map((orderId) => reply(call("lookup", orderId, { orderId }))),
        reply(call("approve", "approve", { amount: 40 })),
        { text: "Done." },
      ]),
    });
    const suspended = await agent.generate("all");
    const interrupt = suspended.interrupt;
    if (interrupt?.definitionId !== "approve") throw new Error("Expected the approve interrupt");
    const resumed = await agent.generate({ resume: { interrupt, value: { ok: true } } });
    expect(resumed.tools.map((tool) => tool.toolCallId)).toEqual([...orders, "approve"]);
    await agent.shutdown();
  });

  it("a denied tool is in the outcome and in the final state", async () => {
    const deny: Plugin = { id: "deny", setup(beavory) { beavory.hook(toolEvents.before, () => ({ decision: "deny", reason: "policy" })); } };
    const agent = new Agent({ id: "denied", tools, model: new MockModel([reply(call("lookup", "a", { orderId: "A-1" })), { text: "Not allowed." }]) });
    const controller = new Controller({ id: "denied", agent, plugins: [deny] });
    await controller.initialize();
    const final = finalTools(await collect(agent.stream("hi")));
    expect(final.outcome).toMatchObject([{ toolName: "lookup", arguments: { orderId: "A-1" }, status: "denied", output: null }]);
    expect(final.state).toEqual(final.outcome);
    await controller.dispose();
  });

  it("lists only this execution's tools, also in a Session and after a reload", async () => {
    // Outlives its first Controller, like a database.
    const backend = { ...createMemoryBackend(), close: async () => { } };
    const agent = new Agent({
      id: "session", tools, model: new MockModel([
        reply(call("lookup", "a", { orderId: "A-1" })), { text: "one" },
        reply(call("approve", "b", { amount: 5 })),
      ]),
    });
    const storage: Plugin = { id: "storage", setup(beavory) { beavory.storage.register(backend); } };
    const controller = new Controller({ id: "session", agent, plugins: [storage] });
    await controller.initialize();
    const session = await controller.createSession({ id: "s" });
    await session.thread.create();
    const outcomes: { text: string; toolCalls: string[] }[] = [];
    session.subscribe((event) => {
      if (event.type === streamEvents.end || event.type === streamEvents.suspended)
        outcomes.push({ text: event.payload.text, toolCalls: event.payload.tools.map((tool) => tool.toolCallId) });
    });
    await session.followUp("first");
    await vi.waitFor(() => expect(outcomes).toHaveLength(1));
    await session.followUp("second");
    await vi.waitFor(() => expect(outcomes).toHaveLength(2));
    expect(outcomes).toEqual([{ text: "one", toolCalls: ["a"] }, { text: "", toolCalls: ["b"] }]);
    const live = session.state.get().tools;
    expect(live).toMatchObject([{ toolCallId: "b", arguments: { amount: 5 }, status: "suspended" }]);
    await controller.dispose();
    const reloaded = new Controller({ id: "session", agent: new Agent({ id: "session", tools, model: new MockModel([]) }), plugins: [storage] });
    await reloaded.initialize();
    expect((await reloaded.getSession("s"))!.state.get().tools).toEqual(live);
    await reloaded.dispose();
  });
});
