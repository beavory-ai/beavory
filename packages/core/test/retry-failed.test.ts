import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
  Agent,
  Controller,
  AssistantMessage,
  HumanMessage,
  MessageCodec,
  BeavoryError,
  defineTool,
  stream as streamHooks,
  type StreamOutcome,
} from "../src/index.js";
import { normalizeUsage } from "../src/trace/usage.js";
import { MockModel, type MockModelScript } from "@beavory/core/testing";
import { fixture } from "./test-fixture.js";
import { MockRuntime } from "../src/testing/mock-runtime.js";

const RATE_LIMITED: MockModelScript = {
  chunks: [{ type: "usage", usage: normalizeUsage({ inputTokens: 3 }) }],
  error: Object.assign(new Error("429 Provider returned error"), { status: 429 }),
};
const ANSWER: MockModelScript = { text: "answer", usage: { inputTokens: 4 } };

function ended(session: import("../src/session.js").Session) {
  return new Promise<{ type: string; payload: any }>((resolve) => {
    const off = session.subscribe((event) => {
      if (event.type === streamHooks.end || event.type === streamHooks.error) {
        off();
        resolve(event);
      }
    });
  });
}

it("retries a failed Session execution from its stored position with recover", async () => {
  const { controller, provider } = await fixture([RATE_LIMITED, ANSWER]);
  try {
    const session = await controller.createSession();
    const thread = await session.thread.create();
    const failed = ended(session);
    const first = await session.followUp("Hello");
    expect((await failed).payload).toMatchObject({ status: "failed" });
    const resumed: string[] = [];
    session.subscribe((event) => {
      if (event.type === streamHooks.resumed) resumed.push(event.payload.reason);
    });
    const done = ended(session);
    const receipt = await session.recover({ streamId: first.streamId });
    const outcome = (await done).payload as StreamOutcome;
    expect(receipt.streamId).toBe(first.streamId);
    expect(resumed).toEqual(["recovery"]);
    expect(outcome).toMatchObject({ status: "completed", endedAt: expect.any(String), error: null });
    expect(outcome.usage.metrics.inputTokens).toMatchObject({ knownTotal: 7, totalAttempts: 2 });
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]!.messages).toEqual(provider.calls[0]!.messages);
    const history = await thread.getHistory();
    expect(history.items.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(await thread.getStream(first.streamId)).toMatchObject({ status: "completed", reason: null, error: null });
  } finally { await controller.dispose(); }
});

it("retries a failed Controller-bound Agent execution with recover", async () => {
  // A model instance, unlike the Session test's registered provider.
  const agent = new Agent({ id: randomUUID(), model: new MockModel([RATE_LIMITED, ANSWER]) });
  const controller = new Controller({ id: randomUUID(), agent });
  try {
    await controller.initialize();
    const failed = await agent.generate("Hello");
    expect(failed.status).toBe("failed");
    const outcome = await agent.generate({ recover: { threadId: failed.threadId, streamId: failed.streamId } });
    expect(outcome).toMatchObject({ status: "completed", streamId: failed.streamId, error: null });
    expect(outcome.messages.map((message) => message.role)).toEqual(["assistant"]);
    expect(outcome.usage.metrics.inputTokens).toMatchObject({ knownTotal: 7, totalAttempts: 2 });
    expect(await controller.queries.getRecord("streams", failed.threadId, failed.streamId))
      .toMatchObject({ status: "completed" });
  } finally { await controller.dispose(); }
});

it("retries a failure on a later turn without running its earlier tool again", async () => {
  let runs = 0;
  const call: MockModelScript = {
    response: {
      message: MessageCodec.encode(new AssistantMessage([
        { type: "tool-call", toolName: "lookup", toolCallId: "call", arguments: {} },
      ]))
    }
  };
  const { controller, provider } = await fixture([call, RATE_LIMITED, ANSWER], [{
    id: "lookup",
    setup(beavory) {
      beavory.tools.register(defineTool({
        name: "lookup", description: "Lookup", inputSchema: z.object({}),
        execute: () => { runs++; return "found"; },
      }));
    },
  }]);
  try {
    const session = await controller.createSession();
    const thread = await session.thread.create();
    const failed = ended(session);
    const first = await session.followUp("Hello");
    expect((await failed).payload).toMatchObject({ status: "failed" });
    const done = ended(session);
    await session.recover({ streamId: first.streamId });
    expect((await done).payload).toMatchObject({ status: "completed" });
    expect(runs).toBe(1);
    expect(provider.calls).toHaveLength(3);
    const history = await thread.getHistory();
    expect(history.items.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    const turns = await thread.listTurns();
    expect(turns.items.map((turn) => turn.status)).toEqual(["completed", "completed"]);
  } finally { await controller.dispose(); }
});

it.each([
  { hook: "context.prepare", turn: 0, failures: 1 }, { hook: "model.select", turn: 0, failures: 1 },
  { hook: "context.prepare", turn: 1, failures: 1 }, { hook: "context.prepare", turn: 1, failures: 2 },
  { hook: "turn.decision", turn: 0, failures: 1 }, { hook: "turn.decision", turn: 1, failures: 2 },
] as const)("keeps one record per turn when $hook of turn $turn fails $failures time(s) and is retried", async ({ hook, turn, failures }) => {
  let runs = 0, failed = 0;
  const events: string[] = [];
  const { controller, provider } = await fixture([{ toolCalls: [{ name: "lookup", input: {} }] }, ANSWER], [{
    id: "lookup",
    setup(beavory) {
      let index = 0;
      beavory.tools.register(defineTool({
        name: "lookup", description: "Lookup", inputSchema: z.object({}),
        execute: () => { runs++; return "found"; },
      }));
      beavory.hook("turn.start", ({ payload }) => { index = payload.index; events.push(`start ${index} ${payload.turnId}`); });
      beavory.hook("turn.end", ({ payload }) => { events.push(`end ${payload.turnId}`); });
      beavory.hook(hook, () => {
        if (index === turn && failed < failures) { failed++; throw new Error("not now"); }
      });
    },
  }]);
  try {
    const { threadId, streamId, status } = await controller.agent.generate("Hello");
    expect(status).toBe("failed");
    const turns = async () => (await controller.queries.listRecords("turns", threadId, { streamId })).items.toSorted((a, b) => a.index - b.index);
    const before = await turns();
    for (let retry = 1; retry <= failures; retry++)
      expect(await controller.agent.generate({ recover: { threadId, streamId } })).toMatchObject({ status: retry < failures ? "failed" : "completed" });
    const after = await turns();
    expect(after.map((record) => [record.index, record.status])).toEqual([[0, "completed"], [1, "completed"]]);
    // A turn that had ended keeps its end, its duration and its one turn.end.
    for (const record of before.filter((entry) => entry.status === "completed")) {
      expect(record.durationMs).toEqual(expect.any(Number));
      expect(after[record.index]).toEqual(record);
      expect(events.filter((event) => event === "end " + record.id)).toHaveLength(1);
    }
    // The retried turn starts again under its own id.
    const starts = (index: number) => new Set(events.filter((event) => event.startsWith(`start ${index} `)));
    expect([...starts(0), ...starts(1)]).toEqual(after.map((record) => `start ${record.index} ${record.id}`));
    expect(runs).toBe(1);
    expect(provider.calls).toHaveLength(2);
    expect((await controller.queries.getHistory(threadId)).items.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant"]);
  } finally { await controller.dispose(); }
});

it("refuses to retry a failed execution once the Thread moved on, and cancel still refuses it", async () => {
  const h = await MockRuntime.create({ modelScripts: [RATE_LIMITED, ANSWER] });
  try {
    const thread = await h.createThread();
    const input = (text: string) => [MessageCodec.encode(new HumanMessage(text))];
    const failed = h.admit({ kind: "input", threadId: thread.id, model: h.provider.ref, input: input("Hello") });
    await h.collect(failed);
    expect((await h.records(failed.id!)).stream.status).toBe("failed");
    await expect(h.agent.cancel(thread.id, failed.id!)).rejects.toMatchObject({ code: "AlreadyTerminal" });
    await h.collect(h.admit({ kind: "input", threadId: thread.id, model: h.provider.ref, input: input("Again") }));
    await expect(h.collect(h.admit({ kind: "recover", threadId: thread.id, streamId: failed.id! })))
      .rejects.toMatchObject({ code: "InvalidTransition" });
    expect((await h.records(failed.id!)).stream.status).toBe("failed");
  } finally { await h.dispose(); }
});

it("still refuses to recover a completed or cancelled execution", async () => {
  const h = await MockRuntime.create({ modelScripts: [ANSWER, { text: "never", gate: new Promise<void>(() => { }) }] });
  try {
    const thread = await h.createThread();
    const input = [MessageCodec.encode(new HumanMessage("Hello"))];
    const completed = h.admit({ kind: "input", threadId: thread.id, model: h.provider.ref, input });
    await h.collect(completed);
    const cancelled = h.admit({ kind: "input", threadId: thread.id, model: h.provider.ref, input: [MessageCodec.encode(new HumanMessage("Again"))] });
    await vi.waitFor(() => expect(h.provider.calls).toHaveLength(2));
    cancelled.abort("stop");
    await h.collect(cancelled);
    expect((await h.records(cancelled.id!)).stream.status).toBe("cancelled");
    for (const stream of [completed, cancelled])
      await expect(h.collect(h.admit({ kind: "recover", threadId: thread.id, streamId: stream.id! })))
        .rejects.toMatchObject({ code: "AlreadyTerminal" });
  } finally { await h.dispose(); }
});

it("clears the failure's end when a retry ends at a tool whose outcome is unknown", async () => {
  const call: MockModelScript = {
    response: {
      message: MessageCodec.encode(new AssistantMessage([
        { type: "tool-call", toolName: "charge", toolCallId: "call", arguments: {} },
      ]))
    }
  };
  const h = await MockRuntime.create({
    modelScripts: [call], plugins: [{
      id: "charge",
      setup(beavory) {
        beavory.tools.register(defineTool({
          name: "charge", description: "Charge", inputSchema: z.object({}),
          // A plugin-sourced error escapes the tool and fails the execution while the call is in flight.
          execute: () => { throw new BeavoryError("GatewayDown", "gateway down", { source: "plugin" }); },
        }));
      },
    }]
  });
  try {
    const thread = await h.createThread();
    const failed = h.admit({ kind: "input", threadId: thread.id, model: h.provider.ref, input: [MessageCodec.encode(new HumanMessage("pay"))] });
    await h.collect(failed);
    const before = (await h.records(failed.id!)).stream;
    expect(before.status).toBe("failed");
    const terminal = (await h.checkpoint(thread.id)).revision;
    await h.collect(h.admit({ kind: "recover", threadId: thread.id, streamId: failed.id! }));
    const after = await h.records(failed.id!);
    expect(after.stream).toMatchObject({ status: "cancelled", reason: "ToolOutcomeUnknown" });
    const ids = new Set(after.messages.map((message) => message.id));
    expect(after.stream.outputMessageIds.every((id) => ids.has(id))).toBe(true);
    // Every record written while the retry ran carries no end of the failure.
    const head = (await h.checkpoint(thread.id)).revision;
    const during = (await h.backend.checkpoints.list(thread.id)).filter((cp) => cp.revision > terminal && cp.revision < head);
    expect(during.length).toBeGreaterThan(0);
    for (const checkpoint of during)
      expect(await h.backend.executions.get("streams", failed.id!, { threadId: thread.id, atCheckpointId: checkpoint.id }))
        .toMatchObject({ status: "interrupted", endedAt: null, reason: null });
  } finally { await h.dispose(); }
});

it("restores a failed execution as failed until the Thread moves on, and the restored Session retries it", async () => {
  const { controller } = await fixture([RATE_LIMITED, ANSWER, ANSWER]);
  try {
    const session = await controller.createSession();
    const thread = await session.thread.create();
    const failed = ended(session);
    const first = await session.followUp("Hello");
    await failed;
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    const record = (await thread.getStream(first.streamId))!;
    const restored = (await controller.getSession(session.id))!;
    expect(restored.state.get()).toMatchObject({
      status: "failed",
      streamId: first.streamId,
      error: record.error,
      reason: record.reason,
      usage: record.directUsage,
    });
    expect(record.error).not.toBeNull();
    expect(restored.state.get().messages.map((message) => message.role)).toEqual(["user"]);
    // A Session switching to the Thread reads the same view.
    const other = await controller.createSession();
    await other.thread.switch(thread.id);
    expect(other.state.get()).toMatchObject({ status: "failed", streamId: first.streamId });
    await other.dispose();
    await session.dispose();
    const done = ended(restored);
    await restored.recover({ streamId: first.streamId });
    expect((await done).payload).toMatchObject({ status: "completed", streamId: first.streamId });
    await vi.waitFor(() => expect(restored.isIdle()).toBe(true));
    expect((await controller.getSession(session.id))!.state.get()).toMatchObject({ status: "idle", streamId: null, error: null });
  } finally { await controller.dispose(); }
});

it("restores a failed execution as idle once a follow-up ran", async () => {
  const { controller } = await fixture([RATE_LIMITED, ANSWER]);
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const failed = ended(session);
    await session.followUp("Hello");
    await failed;
    const done = ended(session);
    await session.followUp("Again");
    expect((await done).payload).toMatchObject({ status: "completed" });
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    expect((await controller.getSession(session.id))!.state.get()).toMatchObject({ status: "idle", streamId: null, error: null });
  } finally { await controller.dispose(); }
});
