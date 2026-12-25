import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { Agent, Controller, EventEnvelope, type Agent as AgentType, type PluginContext, type Stream, type StreamEvent } from "../../src/index.js";
import { jsonSnapshots } from "../../src/helpers/json-snapshot.js";
import { PluginHost } from "../../src/plugins/host.js";
import { StateView } from "../../src/runtime-state.js";
import { MockModel } from "../../src/testing/mock-model.js";
import type { ModelChunk } from "../../src/models/contract.js";

const DELTAS = ["a", "b", "c", "d", "e", "f", "g", "h"];
const ENVELOPE_KEYS = [
  "type", "payload", "controllerId", "agentId", "sessionId", "scope", "threadId", "streamId", "handleId",
  "sequence", "timestamp", "checkpointRevision",
];

async function read(stream: Stream, onEvent: (event: StreamEvent) => unknown = () => { }): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    await onEvent(event);
  }
  return events;
}
const answering = (text: readonly string[] = DELTAS): AgentType =>
  new Agent({ id: randomUUID(), model: new MockModel([{ text }]) });
async function withPlugin<T>(setup: (beavory: PluginContext) => void, run: (agent: AgentType) => Promise<T>): Promise<T> {
  const agent = answering();
  const controller = new Controller({ id: randomUUID(), agent, plugins: [{ id: "watch", setup }] });
  await controller.initialize();
  try { return await run(agent); } finally { await controller.dispose(); }
}
function textOf(event: StreamEvent): string | undefined {
  const part = event.type === "state.changed" ? event.payload.state.currentMessage?.content[0] : undefined;
  return part?.type === "text" ? part.text : undefined;
}

it("dispatches nothing per delta when no handler listens", async () => {
  const dispatch = vi.spyOn(PluginHost.prototype, "dispatch"), capture = vi.spyOn(PluginHost.prototype, "capture");
  try {
    const work: [number, number][] = [];
    for (const count of [1, 50]) {
      const agent = answering(Array.from({ length: count }, () => "x"));
      dispatch.mockClear();
      capture.mockClear();
      const events = await read(agent.stream("go"));
      expect(events.filter((event) => event.type === "text.delta")).toHaveLength(count);
      work.push([dispatch.mock.calls.length, capture.mock.calls.length]);
      await agent.shutdown();
    }
    expect(work[1]).toEqual(work[0]);
  } finally {
    dispatch.mockRestore();
    capture.mockRestore();
  }
});

it("checks as much per delta after a long conversation as after a short one", () => {
  const has = vi.spyOn(jsonSnapshots, "has");
  try {
    const checks = [0, 200].map((length) => {
      const view = new StateView();
      view.update({
        messages: Array.from({ length }, (_, index) => ({
          schemaVersion: 1 as const, id: "m" + index, role: "user" as const, content: [{ type: "text" as const, text: "hi" }],
        })),
      });
      const part = { messageId: "answer", partId: "text", partIndex: 0, attemptId: "a", purpose: "primary" };
      view.consume(new EventEnvelope("text.start", part) as never);
      has.mockClear();
      const state = view.consume(new EventEnvelope("text.delta", { ...part, delta: "x" }) as never)!;
      const calls = has.mock.calls.length;
      expect(state.messages).toHaveLength(length + 1);
      expect([state, state.messages, state.currentMessage!, state.currentMessage!.content].every((value) => Object.isFrozen(value) && jsonSnapshots.has(value))).toBe(true);
      return calls;
    });
    expect(checks[1]).toBe(checks[0]);
  } finally { has.mockRestore(); }
});

it("gives every event of a delta the same frozen envelope fields, number and time", async () => {
  const agent = answering();
  try {
    const events = await read(agent.stream("go"));
    const deltas = events.filter((event) => event.type === "text.delta");
    expect(deltas.map((event) => event.payload.delta)).toEqual(DELTAS);
    for (const delta of deltas) {
      const changed = events[events.indexOf(delta) + 1]!;
      expect(changed.type).toBe("state.changed");
      expect(changed).toMatchObject({ sequence: delta.sequence, timestamp: delta.timestamp, streamId: delta.streamId, handleId: delta.handleId });
      for (const event of [delta, changed]) {
        expect(Object.isFrozen(event)).toBe(true);
        expect(Object.keys(event)).toEqual(ENVELOPE_KEYS);
      }
      expect(Object.keys(delta.payload)).toEqual(["messageId", "partId", "partIndex", "delta", "attemptId", "purpose", "parentToolExecutionId"]);
    }
    expect(deltas.map((event) => event.sequence! - deltas[0]!.sequence!)).toEqual(DELTAS.map((_, index) => index));
  } finally { await agent.shutdown(); }
});

it("copies known context fields into an envelope, fills the time and refuses a scope that is not JSON", () => {
  const scope = { user: "u" };
  const event = new EventEnvelope("test.notice", null, { scope, streamId: null, sequence: 3 });
  expect(Object.keys(event)).toEqual(ENVELOPE_KEYS);
  expect(event).toMatchObject({ scope: { user: "u" }, streamId: null, sequence: 3, timestamp: expect.any(String) });
  expect(event.controllerId).toBeUndefined();
  expect(event.scope).not.toBe(scope);
  expect(Object.isFrozen(event.scope)).toBe(true);
  expect(() => new EventEnvelope("test.notice", null, { scope: { bad: () => { } } as never })).toThrow(expect.objectContaining({ code: "InvalidData" }));
});

it("coalesces state for a slow consumer at the same points", async () => {
  const seen: (string | undefined)[][] = [];
  // Microtask turns between two reads: how many a delta takes decides which states a consumer still finds queued.
  for (const turns of [0, 6]) {
    const agent = answering();
    const events = await read(agent.stream("go"), async () => { for (let turn = 0; turn < turns; turn++) await undefined; });
    expect(events.filter((event) => event.type === "text.delta")).toHaveLength(DELTAS.length);
    seen.push(events.map(textOf).filter((text) => text !== undefined));
    await agent.shutdown();
  }
  const whole = DELTAS.join("");
  expect(seen).toEqual([
    ["", "a", "ab", "abc", "abcd", "abcde", "abcdef", "abcdefg", whole, whole, whole],
    ["abc", "abcdefg", whole],
  ]);
});

it("keeps state independent of a chunk the adapter reuses", async () => {
  const model = new MockModel([{ text: DELTAS }]);
  const original = model.stream.bind(model);
  let shared: Record<string, unknown> | undefined;
  model.stream = async function* (request, context) {
    for await (const chunk of original(request, context)) {
      if (chunk.type !== "text.delta") { yield chunk; continue; }
      shared = Object.assign(shared ?? {}, chunk);
      yield shared as unknown as ModelChunk;
      Object.assign(shared, { delta: "changed", partIndex: 9, messageId: "other" });
    }
  };
  const agent = new Agent({ id: randomUUID(), model });
  try {
    const events = await read(agent.stream("go"));
    expect(events.filter((event) => event.type === "text.delta").map((event) => event.payload.delta)).toEqual(DELTAS);
    const texts = events.map(textOf).filter((text) => text);
    expect(texts.slice(0, 3)).toEqual(["a", "ab", "abc"]);
    expect(new Set(events.map((event) => event.type === "state.changed" && event.payload.state.currentMessage?.id).filter(Boolean)).size).toBe(1);
  } finally { await agent.shutdown(); }
});

it("gives a state.changed handler the execution's context after an event nobody handles", async () => {
  const contexts: Record<string, any>[] = [];
  await withPlugin((beavory) => {
    beavory.hook("state.changed", (event, context) => {
      if (textOf(event as StreamEvent) === "ab") contexts.push(context);
    });
  }, async (agent) => {
    const stream = agent.stream("go", { context: { tenant: "t" } });
    const events = await read(stream);
    const delta = events.find((event) => event.type === "text.delta" && event.payload.delta === "b")!;
    const turn = events.find((event) => event.type === "turn.start")!;
    expect(contexts).toHaveLength(1);
    expect(Object.keys(contexts[0]!)).toEqual([
      "agentId", "controllerId", "scope", "sessionId", "streamId", "handleId", "threadId", "sequence", "timestamp",
      "signal", "context", "turnId", "startIndex", "initialDecision", "allowedHandlerIds", "suspend", "onDecision", "registry",
    ]);
    expect(contexts[0]).toMatchObject({
      sequence: delta.sequence, timestamp: delta.timestamp, streamId: stream.id, handleId: stream.handleId,
      context: { tenant: "t" }, turnId: turn.payload.turnId, startIndex: 0, allowedHandlerIds: ["watch:state.changed:0"],
      signal: expect.any(AbortSignal),
    });
  });
});

it("keeps an execution's text.delta handlers but looks state.changed up for each change", async () => {
  let beavory!: PluginContext;
  const seen: string[] = [], off: (() => void)[] = [];
  const record = (name: "text.delta" | "state.changed", label: string) => beavory.hook(name, (value) => {
    const event = value as StreamEvent;
    const text = event.type === "text.delta" ? event.payload.delta : textOf(event);
    if (text === "b" || text === "ab" || text === "h" || text === DELTAS.join("")) seen.push(label + ":" + text);
  });
  await withPlugin((context) => {
    beavory = context;
    off.push(record("text.delta", "delta"), record("state.changed", "state"));
  }, (agent) => read(agent.stream("go"), (event) => {
    if (event.type !== "text.delta" || event.payload.delta !== "d") return;
    for (const remove of off) remove();
    // Registered during the execution: it takes part from the next one on.
    record("text.delta", "late delta");
    record("state.changed", "late state");
  }));
  expect(seen).toEqual(["delta:b", "state:ab", "delta:h"]);
});

it("still validates what a text.delta handler left in the payload", async () => {
  for (const change of [{ partIndex: Number.NaN }, { text: { bad: () => { } } }]) {
    const events = await withPlugin((beavory) => {
      beavory.hook("text.delta", (event) => { Object.assign(event.payload, change); });
    }, (agent) => read(agent.stream("go")));
    expect(events.find((event) => event.type === "model.error")!.payload.error.code).toBe("InvalidData");
    expect(events.at(-1)).toMatchObject({ type: "state.changed", payload: { state: { status: "failed" } } });
  }
});
