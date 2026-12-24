import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { MessageCodec } from "../../src/messages/codec.js";
import { HumanMessage } from "../../src/messages/message.js";
import type { Plugin } from "../../src/plugins/context.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import type { CommitBatch } from "../../src/state/storage-ports.js";
import type { MockModelScript } from "../../src/testing/mock-model.js";
import { MockRuntime } from "../../src/testing/mock-runtime.js";
import { defineTool } from "../../src/tools/tool.js";
import { defineInterruption } from "../../src/index.js";
import { COMMIT_CRASHES, HOOK_CRASHES, runCrashes, SCENARIOS, type ScenarioName } from "./crash-matrix.js";

const ANSWER: MockModelScript = { text: "answer" };
const calls = (count: number): MockModelScript => ({ toolCalls: Array.from({ length: count }, () => ({ name: "work", input: {} })) });
const work = defineTool({ name: "work", description: "Work", inputSchema: z.object({}), execute: () => "done" });

/** A runtime that records every stored commit and every event as one ordered log. */
async function logged(scripts: readonly MockModelScript[], plugins: readonly Plugin[] = []) {
  const backend = createMemoryBackend(), commit = backend.commits.commit;
  const batches: CommitBatch[] = [], log: string[] = [];
  backend.commits.commit = async (batch, lease) => {
    const receipt = await commit(batch, lease);
    batches.push(batch);
    log.push("commit");
    return receipt;
  };
  const h = await MockRuntime.create({ backend, tools: { work }, plugins, modelScripts: scripts });
  const thread = await h.createThread();
  const admit = () => {
    batches.length = log.length = 0;
    return h.admit({ kind: "input", threadId: thread.id, model: h.provider.ref, input: [MessageCodec.encode(new HumanMessage("ask"))] });
  };
  return { h, thread, batches, log, admit };
}
const tools = (batch: CommitBatch) => batch.records.flatMap((record) => record.kind === "tool_executions" ? [record.data.status] : []);
/** Cause, phase, the added message and the tool records of a commit. */
const point = (batch: CommitBatch) => [
  batch.checkpoint.cause, batch.checkpoint.execution?.phase ?? "ended", ...batch.messages.append.map((message) => message.role), ...tools(batch),
].join(" ");

describe("commit points", () => {
  it("commits a plain turn four times", async () => {
    const { h, batches, admit } = await logged([ANSWER]);
    try {
      await h.collect(admit());
      expect(batches.map(point)).toEqual([
        "InputCommitted BeforeTurn user",
        "ExecutionTransition ModelPending",
        "MessageCommitted TurnBoundary assistant",
        "Terminal ended",
      ]);
    } finally { await h.dispose(); }
  });

  it("commits a one-tool turn nine times", async () => {
    const { h, batches, admit } = await logged([calls(1), ANSWER]);
    try {
      await h.collect(admit());
      expect(batches.map(point)).toEqual([
        "InputCommitted BeforeTurn user",
        "ExecutionTransition ModelPending",
        "MessageCommitted BeforeTool assistant pending",
        "ExecutionTransition ToolPending running",
        "ExecutionTransition ToolPending succeeded",
        "MessageCommitted TurnBoundary tool succeeded",
        "ExecutionTransition ModelPending",
        "MessageCommitted TurnBoundary assistant",
        "Terminal ended",
      ]);
    } finally { await h.dispose(); }
  });

  it("commits each of two tools three times, and leaves BeforeTool while one still needs its message", async () => {
    const { h, batches, admit } = await logged([calls(2), ANSWER]);
    try {
      await h.collect(admit());
      expect(batches.map((batch) => batch.checkpoint.cause + " " + (batch.checkpoint.execution?.phase ?? "ended"))).toEqual([
        "InputCommitted BeforeTurn",
        "ExecutionTransition ModelPending",
        "MessageCommitted BeforeTool",
        ...Array.from({ length: 4 }, () => "ExecutionTransition ToolPending"),
        "MessageCommitted BeforeTool",
        "MessageCommitted TurnBoundary",
        "ExecutionTransition ModelPending",
        "MessageCommitted TurnBoundary",
        "Terminal ended",
      ]);
      expect(batches.map((batch) => batch.checkpoint.execution?.pendingToolExecutionIds.length ?? 0)).toEqual([0, 0, 2, 2, 2, 2, 2, 1, 0, 0, 0, 0]);
    } finally { await h.dispose(); }
  });

  it("stores the policy decision and the prepared arguments before the tool runs", async () => {
    const { h, batches, admit } = await logged([calls(1), ANSWER], [{
      id: "prepare",
      setup(tessar) { tessar.hook("tool.prepare", ({ payload }) => ({ ...payload, arguments: { prepared: true } })); },
    }]);
    try {
      await h.collect(admit());
      const before = batches.flatMap((batch) => batch.records).find((record) => record.kind === "tool_executions" && record.data.status === "running");
      expect(before?.data).toMatchObject({ arguments: { prepared: true }, policyDecision: { decision: "allowed" }, startedAt: expect.any(String) });
    } finally { await h.dispose(); }
  });

  it("reports a message and a checkpoint right after the commit that holds them", async () => {
    const seen: string[] = [];
    const run = await logged([calls(2), ANSWER], [{
      id: "observer",
      setup(tessar) {
        tessar.hook("checkpoint.committed", ({ payload }) => {
          seen.push("checkpoint");
          expect(run.batches.at(-1)!.checkpoint.id).toBe(payload.checkpointId);
        });
        tessar.hook("message.committed", ({ payload }) => {
          seen.push(payload.message.role);
          expect(run.batches.at(-1)!.checkpoint.id).toBe(payload.checkpointId);
          expect(run.batches.at(-1)!.messages.append.map((message) => message.id)).toEqual([payload.message.id]);
        });
      },
    }]);
    try {
      await run.h.collect(run.admit());
      expect(seen.filter((entry) => entry !== "checkpoint")).toEqual(["assistant", "tool", "tool", "assistant"]);
      expect(run.h.controller.diagnostics).toEqual([]);
    } finally { await run.h.dispose(); }
  });
});

describe("what still commits at once", () => {
  it("a plugin's decision, with the decision in the commit", async () => {
    const decided = (batches: readonly CommitBatch[]) => batches.flatMap((batch) => {
      const cursor = batch.checkpoint.execution?.handlerCursor;
      return cursor?.decisions.length ? [cursor.eventId + " " + (cursor.decisions.at(-1) as { decision: string }).decision] : [];
    });
    const { h, batches, admit } = await logged([calls(1), ANSWER], [{
      id: "decide",
      setup(tessar) {
        const allow = () => ({ decision: "allow" as const });
        for (const event of ["stream.before", "model.select", "turn.decision"] as const) tessar.hook(event, allow);
        tessar.hook("tool.before", () => ({ decision: "deny" as const, reason: "no" }));
      },
    }]);
    try {
      await h.collect(admit());
      expect(decided(batches)).toEqual([
        "stream.before allow", "model.select allow", "tool.before deny", "turn.decision allow", "model.select allow", "turn.decision allow",
      ]);
    } finally { await h.dispose(); }
  });

  it("a suspension", async () => {
    const Approval = defineInterruption({ id: "approve", version: 1, responseSchema: z.object({}), resolve: () => ({ decision: "allow" as const }) });
    const { h, thread, batches, admit } = await logged([calls(1), ANSWER], [{
      id: "approval",
      setup(tessar) {
        tessar.interruptions.register(Approval);
        tessar.hook("tool.before", (_event, context) => context.suspend(Approval));
      },
    }]);
    try {
      await h.collect(admit());
      expect(batches.map(point).slice(2)).toEqual(["MessageCommitted BeforeTool assistant pending", "Suspended Suspended"]);
      const interruptId = (await h.checkpoint(thread.id)).execution!.pendingInterruptId!;
      batches.length = 0;
      await h.collect(h.admit({ kind: "resume", threadId: thread.id, interruptId, value: {} }));
      expect(batches.map(point).slice(0, 3)).toEqual([
        "Resumed BeforeTool", "ExecutionTransition ToolPending running", "ExecutionTransition ToolPending succeeded",
      ]);
    } finally { await h.dispose(); }
  });

  it("context.state.commit(), with the turn it was called in", async () => {
    const stored: unknown[] = [];
    const run = await logged([ANSWER], [{
      id: "count",
      setup(tessar) {
        const State = tessar.state.define({ namespace: "count", version: 1, schema: z.number(), initial: 0 });
        tessar.hook("turn.start", async (_event, context) => {
          context.state.update(State, () => 1);
          const id = await context.state.commit();
          const { checkpoint, records } = run.batches.at(-1)!;
          stored.push(checkpoint.id === id, checkpoint.cause, checkpoint.execution?.phase, checkpoint.state.pluginStates[0]?.data, records.map((record) => record.kind));
        });
      },
    }]);
    try {
      await run.h.collect(run.admit());
      expect(stored).toEqual([true, "PluginStateCommitted", "BeforeModel", 1, ["turns"]]);
    } finally { await run.h.dispose(); }
  });

  it("an accepted signal", async () => {
    const gate = Promise.withResolvers<void>();
    const { h, batches, admit } = await logged([{ ...ANSWER, gate: gate.promise }, ANSWER]);
    try {
      const stream = admit(), done = h.collect(stream);
      await vi.waitFor(() => expect(h.provider.calls).toHaveLength(1));
      await h.agent.sendSignal({ streamId: stream.id!, content: "hurry" });
      await vi.waitFor(() => expect(batches.at(-1)!.checkpoint.execution?.pendingSignals).toHaveLength(1));
      expect(h.provider.calls).toHaveLength(1);
      gate.resolve();
      await done;
      expect(batches.flatMap((batch) => batch.messages.append.map((message) => message.role))).toEqual(["user", "assistant", "user", "assistant"]);
    } finally { gate.resolve(); await h.dispose(); }
  });
});

/** Hundreds of runs in one test: several seconds, more with other test files beside it. */
const TWO_LOSSES_TIMEOUT_MS = 60_000;

describe("a process lost at any point recovers", () => {
  const cases = (Object.keys(SCENARIOS) as ScenarioName[]).flatMap((name) => [...COMMIT_CRASHES, ...HOOK_CRASHES].map((at) => ({ name, at })));
  it.each(cases)("$name, lost at $at", async ({ name, at }) => {
    const count = await runCrashes(name, at, async () => createMemoryBackend());
    // The matrix reached the point: tool hooks run only for a call, and tool.before only for one with valid input.
    const reached = !at.startsWith("tool.") || (SCENARIOS[name].history.some((entry) => typeof entry === "string" && entry.startsWith("assistant:work")) && !(at === "tool.before" && name === "a tool call with invalid input"));
    expect(count > 0).toBe(reached);
  });

  it.each(Object.keys(SCENARIOS) as ScenarioName[])("%s, and lost again at any commit while it recovers", async (name) => {
    expect(await runCrashes(name, "lost-answer", async () => createMemoryBackend(), "next-write")).toBeGreaterThan(0);
  }, TWO_LOSSES_TIMEOUT_MS);
});
