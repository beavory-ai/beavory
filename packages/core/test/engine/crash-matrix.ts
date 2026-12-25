import { randomUUID } from "node:crypto";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import { expect, it } from "vitest";
import { z } from "zod";
import { Agent, type ExecutionRequest } from "../../src/agent.js";
import { Controller } from "../../src/controller.js";
import { errorFromInfo, BeavoryError } from "../../src/errors.js";
import type { ToolDecision } from "../../src/events/type.js";
import { defineInterruption } from "../../src/engine/interrupt.js";
import { outputSpec } from "../../src/engine/output.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { AssistantMessage, HumanMessage, type MessageData } from "../../src/messages/message.js";
import type { Plugin } from "../../src/plugins/context.js";
import { openToolCalls } from "../../src/state/commit.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import type { PluginStateContext } from "../../src/state/plugin-state.js";
import type { CommitBatch, Lease, StorageBackend } from "../../src/state/storage-ports.js";
import { ThreadService } from "../../src/state/threads.js";
import { MockModel, type MockModelScript } from "../../src/testing/mock-model.js";
import { createTool } from "../../src/tools/tool.js";

/**
 * How a process is lost at commit `n`: `next-write` stops it as late as possible, `lost-answer` as early as possible
 * (the commit is stored, its answer never arrives), and `failing-writes` keeps it running while every later commit fails.
 */
export const COMMIT_CRASHES = ["next-write", "lost-answer", "failing-writes"] as const;
export const HOOK_CRASHES = [
  "stream.before", "turn.start", "model.select", "context.prepare", "turn.end", "turn.decision",
  "tool.prepare", "tool.before", "tool.result", "message.prepare",
] as const;
type HookName = (typeof HOOK_CRASHES)[number];
export type Crash = { at: (typeof COMMIT_CRASHES)[number] | HookName; n: number };

const PROMPT = "ask";
const SIGNAL = "hurry";
/** Event-loop turns a sent signal gets to be stored; it never is when writes fail. */
const SIGNAL_TURNS = 20;
/** Requests one process may need to end an execution: a bound, so that a regression fails instead of looping. */
const MAX_REQUESTS = 10;
const ANSWER: MockModelScript = { text: "answer" };
// Explicit call ids: a later process plays the scripts from another position.
const work = (...indexes: (number | string)[]): MockModelScript => ({
  response: {
    message: MessageCodec.encode(new AssistantMessage(indexes.map((index) =>
      ({ type: "tool-call", toolCallId: "call-" + index, toolName: "work", arguments: { index, prepared: 0 } })))),
  },
});
const OUTPUT = z.object({ ok: z.boolean() });
interface Scenario {
  scripts: readonly MockModelScript[];
  /** `role:text` of the finished history. */
  history: readonly string[];
  /** Tool calls that run, by index. */
  runs: readonly number[];
  /** What the decision hooks return; without it they return nothing. */
  decide?: (index: number) => ToolDecision;
  /** The hook that sends a signal, unless the signal is stored already. `history` is the one with it. */
  signalIn?: "turn.start" | "turn.end";
  /** Where tool call 1 suspends; whichever process finds it suspended answers it. */
  suspendIn?: "tool.before" | "execute";
  /** The hook that throws, and at which of its calls, over all processes. A failed execution is retried. */
  fail?: { in: HookName; at: readonly number[] };
  /** The hooks that save plugin state with `context.state.commit()`. */
  saves?: readonly HookName[];
  /** Asks for `OUTPUT`. */
  output?: boolean;
}
/** `prepared` is 1 when `tool.prepare` transformed the arguments once, and one `!` shows one `tool.result` transform. */
export const SCENARIOS = {
  plain: { scripts: [ANSWER], history: ["user:ask", "assistant:answer"], runs: [] },
  "one tool": {
    scripts: [work(0), ANSWER], runs: [0],
    history: ["user:ask", "assistant:work", "tool:ran 0 prepared 1!", "assistant:answer"],
  },
  "two parallel tools": {
    scripts: [work(0, 1), ANSWER], runs: [0, 1],
    history: ["user:ask", "assistant:work,work", "tool:ran 0 prepared 1!", "tool:ran 1 prepared 1!", "assistant:answer"],
  },
  "one tool, plugins decide": {
    scripts: [work(0), ANSWER], runs: [0], decide: () => ({ decision: "allow" }),
    history: ["user:ask", "assistant:work", "tool:ran 0 prepared 1!", "assistant:answer"],
  },
  "two tools, the first denied": {
    scripts: [work(0, 1), ANSWER], runs: [1], decide: (index) => index ? { decision: "allow" } : { decision: "deny", reason: "no" },
    history: ["user:ask", "assistant:work,work", "tool:no!", "tool:ran 1 prepared 1!", "assistant:answer"],
  },
  "a tool call with invalid input": {
    scripts: [work("x"), ANSWER], runs: [],
    history: ["user:ask", "assistant:work", expect.stringMatching(/^tool:Tool failed: [^]*[^!]!$/), "assistant:answer"],
  },
  "two tools, the second needs approval": {
    scripts: [work(0, 1), ANSWER], runs: [0, 1], suspendIn: "tool.before",
    history: ["user:ask", "assistant:work,work", "tool:ran 0 prepared 1!", "tool:ran 1 prepared 1!", "assistant:answer"],
  },
  "two tools, the second suspends": {
    scripts: [work(0, 1), ANSWER], runs: [0, 1], suspendIn: "execute",
    history: ["user:ask", "assistant:work,work", "tool:ran 0 prepared 1!", "tool:ran 1 prepared 1!", "assistant:answer"],
  },
  "a signal at the turn's start": {
    scripts: [ANSWER], history: ["user:ask", "user:hurry", "assistant:answer"], runs: [], signalIn: "turn.start",
  },
  "a signal at the turn's end": {
    scripts: [ANSWER, ANSWER], history: ["user:ask", "assistant:answer", "user:hurry", "assistant:answer"], runs: [], signalIn: "turn.end",
  },
  "two turns with a tool": {
    scripts: [work(0), work(1), ANSWER], runs: [0, 1],
    history: ["user:ask", "assistant:work", "tool:ran 0 prepared 1!", "assistant:work", "tool:ran 1 prepared 1!", "assistant:answer"],
  },
  "an answer that needs a repair turn": {
    scripts: [{ text: "no" }, { text: '{"ok":true}' }], runs: [], output: true,
    history: ["user:ask", "assistant:no", expect.stringMatching(/^user:Your answer did not match/), 'assistant:{"ok":true}'],
  },
  "one tool, hooks save state": {
    scripts: [work(0), ANSWER], runs: [0], saves: HOOK_CRASHES,
    history: ["user:ask", "assistant:work", "tool:ran 0 prepared 1!", "assistant:answer"],
  },
  "a signal at the turn's start, plugins decide": {
    scripts: [ANSWER], history: ["user:ask", "user:hurry", "assistant:answer"], runs: [], signalIn: "turn.start", decide: () => ({ decision: "allow" }),
  },
  // Saves in the hooks that follow a decision: saves in every hook are the one-tool scenario's.
  "a repair turn, plugins decide and save state": {
    scripts: [{ text: "no" }, { text: '{"ok":true}' }], runs: [], output: true, saves: ["turn.start", "context.prepare", "message.prepare"], decide: () => ({ decision: "allow" }),
    history: ["user:ask", "assistant:no", expect.stringMatching(/^user:Your answer did not match/), 'assistant:{"ok":true}'],
  },
  "model.select fails": {
    scripts: [ANSWER], history: ["user:ask", "assistant:answer"], runs: [], fail: { in: "model.select", at: [1] },
  },
  "context.prepare fails twice after a tool": {
    scripts: [work(0), ANSWER], runs: [0], fail: { in: "context.prepare", at: [2, 3] },
    history: ["user:ask", "assistant:work", "tool:ran 0 prepared 1!", "assistant:answer"],
  },
  "turn.decision fails after a tool": {
    scripts: [work(0), ANSWER], runs: [0], fail: { in: "turn.decision", at: [1] },
    history: ["user:ask", "assistant:work", "tool:ran 0 prepared 1!", "assistant:answer"],
  },
  "tool.result fails": {
    scripts: [work(0), ANSWER], runs: [0], fail: { in: "tool.result", at: [1] },
    history: ["user:ask", "assistant:work", "tool:ran 0 prepared 1!", "assistant:answer"],
  },
} satisfies Record<string, Scenario>;
export type ScenarioName = keyof typeof SCENARIOS;

const Approval = defineInterruption({ id: "approve", version: 1, responseSchema: z.object({}), resolve: () => ({ decision: "allow" as const }) });

const line = (message: MessageData) => message.role + ":" + message.content.map((part) =>
  part.type === "text" ? part.text : part.type === "tool-call" ? part.toolName : part.type).join(",");

/** Whether one answer calls two tools that both run. */
const parallel = ({ history, runs }: Scenario) => history[1] === "assistant:work,work" && runs.length > 1;

/** Whether an accepted signal is stored, still pending or as a message. */
async function signalStored(store: StorageBackend, threadId: string): Promise<boolean> {
  const { state, execution } = (await store.checkpoints.get((await store.threads.get(threadId))!.currentCheckpointId))!;
  return [...state.messages, ...(execution?.pendingSignals ?? [])].some((message) => line(message) === "user:" + SIGNAL);
}

/** What all processes of one case share. */
interface Shared {
  /** Calls of the hook that fails. */
  failing: number;
  /** Decisions in the stored checkpoints, by event and what it decided, and those asked for again. */
  decided: Set<string>;
  repeated: string[];
}
/** Follows what the stored checkpoints say was decided. A model call ends the step that `model.select` decided. */
function noteDecisions({ decided }: Shared, { checkpoint: { execution }, records }: CommitBatch) {
  for (const record of records) if (record.kind === "tool_executions" && record.data.policyDecision) decided.add("tool.before " + record.id);
  if (!execution) return;
  const { handlerCursor: cursor, turnId, phase } = execution;
  if (cursor?.decisions.length)
    decided.add(cursor.eventId + " " + (cursor.eventId === "tool.before" ? (cursor.payload as { toolExecutionId: string }).toolExecutionId : turnId));
  if (phase === "ModelPending") decided.delete("model.select " + turnId);
}

/** One process over a shared store. Once lost, nothing it still runs has an effect: every store call, tool and hook hangs. */
function startProcess(store: StorageBackend, scenario: Scenario, shared: Shared, crash?: Crash) {
  const gone = Promise.withResolvers<void>();
  const never = new Promise<never>(() => { });
  const process = {
    lost: false, failing: false, signalled: false, commits: 0, hooks: 0, runs: [] as number[],
    /** What the committed events claimed is stored. */
    claimed: { messages: [] as string[], checkpoints: [] as string[] },
    leases: [] as Lease[], gone: gone.promise,
    lose() { process.lost = true; gone.resolve(); return never; },
  };
  const commit = async (batch: CommitBatch, lease: Lease) => {
    const last = crash?.n === process.commits;
    if (last && crash?.at === "next-write") return process.lose();
    if (last && crash?.at === "failing-writes") {
      process.failing = true;
      throw new BeavoryError("StorageUnavailable", "write lost");
    }
    const receipt = await store.commits.commit(batch, lease);
    process.commits++;
    noteDecisions(shared, batch);
    return crash?.at === "lost-answer" && crash.n === process.commits ? process.lose() : receipt;
  };
  const guard = <T extends object>(target: T, own: Partial<T> = {}): T => new Proxy(target, {
    get(_, key) {
      const value = Reflect.get(own, key) ?? Reflect.get(target, key);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        if (process.lost) return never;
        const result = await value.apply(target, args);
        return process.lost ? never : result;
      };
    },
  });
  const backend: StorageBackend = {
    id: store.id, capabilities: store.capabilities, records: guard(store.records), sessions: guard(store.sessions),
    ownedState: guard(store.ownedState), threads: guard(store.threads), executions: guard(store.executions),
    checkpoints: guard(store.checkpoints), commits: guard(store.commits, { commit }),
    ownership: guard(store.ownership, {
      acquire: async (request) => {
        const lease = await store.ownership.acquire(request);
        process.leases.push(lease);
        return lease;
      },
    }),
    close: () => store.close(),
  };
  /** Enters a hook, or is lost inside it. */
  const inside = async <T>(name: HookName, result: () => T): Promise<Awaited<T>> => {
    if (process.lost) return never;
    if (crash?.at === name && ++process.hooks === crash.n) return process.lose();
    if (scenario.fail?.in === name && scenario.fail.at.includes(++shared.failing)) throw new Error("failed in " + name);
    return await result();
  };
  return { process, backend, inside, never };
}

async function runtime(agentId: string, scenario: Scenario, store: StorageBackend, shared: Shared, scripts: readonly MockModelScript[], crash?: Crash) {
  const { process, backend, inside, never } = startProcess(store, scenario, shared, crash);
  const signal = async (hook: "turn.start" | "turn.end", context: { readonly [key: string]: unknown }) => {
    const threadId = String(context.threadId), streamId = String(context.streamId);
    if (scenario.signalIn !== hook || await signalStored(store, threadId)) return;
    process.signalled = true;
    await agent.sendSignal({ streamId, content: SIGNAL });
    for (let turn = 0; turn < SIGNAL_TURNS && !(await signalStored(store, threadId)); turn++) await nextMacrotask();
    if (process.lost) await never;
  };
  const secondRan = Promise.withResolvers<void>();
  const plugin: Plugin = {
    id: "observer",
    setup(beavory) {
      beavory.interruptions.register(Approval);
      const saves = beavory.state.define({ namespace: "saves", version: 1, schema: z.number(), initial: 0 });
      const save = async (hook: HookName, { state, turnId }: { state: PluginStateContext; turnId?: unknown }) => {
        // Before the input is stored there is no execution to save.
        if (!scenario.saves?.includes(hook) || !turnId) return;
        state.update(saves, (count) => count + 1);
        await state.commit();
      };
      const decide = (event: "stream.before" | "model.select" | "turn.decision") => beavory.hook(event, (_event, context) => inside(event, async () => {
        const key = event + " " + (context.turnId ?? null);
        if (shared.decided.has(key)) shared.repeated.push(key);
        await save(event, context);
        return scenario.decide ? { decision: "allow" as const } : undefined;
      }));
      decide("stream.before");
      decide("model.select");
      decide("turn.decision");
      beavory.hook("turn.start", (_event, context) => inside("turn.start", async () => {
        await save("turn.start", context);
        await signal("turn.start", context);
      }));
      beavory.hook("context.prepare", (_event, context) => inside("context.prepare", async () => { await save("context.prepare", context); }));
      beavory.hook("message.prepare", (_event, context) => inside("message.prepare", async () => { await save("message.prepare", context); }));
      beavory.hook("turn.end", (_event, context) => inside("turn.end", () => signal("turn.end", context)));
      beavory.hook("tool.prepare", ({ payload }, context) => inside("tool.prepare", async () => {
        await save("tool.prepare", context);
        return { ...payload, arguments: { ...payload.arguments, prepared: Number(payload.arguments.prepared) + 1 } };
      }));
      beavory.hook("tool.before", ({ payload }, context) => inside("tool.before", async () => {
        const key = "tool.before " + payload.toolExecutionId, index = Number(payload.arguments.index);
        if (shared.decided.has(key)) shared.repeated.push(key);
        await save("tool.before", context);
        return scenario.suspendIn === "tool.before" && index === 1 ? context.suspend(Approval) : scenario.decide?.(index);
      }));
      beavory.hook("tool.result", ({ payload }, context) => inside("tool.result", async () => {
        await save("tool.result", context);
        return { ...payload, content: [{ type: "text" as const, text: line(payload).slice("tool:".length) + "!" }] };
      }));
      beavory.hook("model.recover", () => ({ decision: "retry" as const }));
      beavory.hook("message.committed", ({ payload }) => { if (!process.lost) process.claimed.messages.push(payload.message.id); });
      beavory.hook("checkpoint.committed", ({ payload }) => { if (!process.lost) process.claimed.checkpoints.push(payload.checkpointId); });
    },
  };
  const tool = createTool({
    name: "work", description: "Work", inputSchema: z.object({ index: z.number(), prepared: z.number() }), responseSchema: z.object({}),
    resume: async (_response, { index, prepared }) => {
      if (process.lost) return never;
      process.runs.push(index);
      return `ran ${index} prepared ${prepared}`;
    },
    execute: async ({ index, prepared }, context) => {
      if (process.lost) return never;
      if (index === 1 && scenario.suspendIn === "execute") {
        secondRan.resolve();
        return context.suspend();
      }
      process.runs.push(index);
      // Parallel calls finish in the reverse of the call order; a recovery, or a process whose
      // writes fail, may run only one of them.
      if (index === 1) secondRan.resolve();
      else if (crash && crash.at !== "failing-writes" && parallel(scenario)) {
        await secondRan.promise;
        await nextMacrotask();
      }
      return `ran ${index} prepared ${prepared}`;
    },
  });
  const provider = new MockModel(scripts);
  const agent = new Agent({ id: agentId, model: provider.ref, tools: { work: tool } });
  const controller = new Controller({
    id: randomUUID(), agent, plugins: [
      { id: "storage", setup(beavory) { beavory.storage.register(backend); } },
      { id: "provider", setup(beavory) { beavory.models.register({ id: provider.ref.providerId, create: (id) => provider.withModel(id) }); } },
      plugin,
    ],
  });
  await controller.initialize();
  const output = scenario.output ? { outputSchema: OUTPUT, output: await outputSpec(OUTPUT) } : {};
  let requests = 0;
  /** Runs a request, then retries the failure or answers the suspension it ended at, if any. */
  const run = async (request: ExecutionRequest, admitted?: (streamId: string) => void) => {
    if (++requests > MAX_REQUESTS) throw new Error("The execution does not end");
    const { threadId } = request, stream = agent.admit({ ...request, ...output });
    admitted?.(stream.id!);
    let failed = false;
    for await (const event of stream) {
      if (event.type === "stream.error") throw errorFromInfo(event.payload.error);
      failed ||= event.type === "stream.end" && event.payload.status === "failed";
    }
    if (failed) return run({ kind: "recover", threadId, streamId: stream.id! });
    const interruptId = (await controller.queries.snapshot(threadId)).execution?.pendingInterruptId;
    if (interruptId) await run({ kind: "resume", threadId, interruptId, value: {} });
  };
  return { process, provider, agent, controller, run };
}

/**
 * Loses one process after another, each at its crash and the later ones while they recover, checks what each left behind,
 * then recovers in a last one and checks the end. Returns how many of the crashes were reached before the run ended.
 */
async function loseAndRecover(scenario: Scenario, createStore: () => Promise<StorageBackend>, crashes: readonly Crash[]): Promise<number> {
  const store = await createStore(), agentId = randomUUID();
  const thread = await new ThreadService(store).create(), threadId = thread.id;
  const shared: Shared = { failing: 0, decided: new Set(), repeated: [] };
  const read = async () => ({
    messages: (await store.checkpoints.get((await store.threads.get(threadId))!.currentCheckpointId))!.state.messages,
    stream: (await store.executions.get("streams", streamId, { threadId }))!,
    turns: await store.executions.listRecords("turns", threadId),
    attempts: await store.executions.listRecords("model_attempts", threadId),
    tools: await store.executions.listRecords("tool_executions", threadId),
  });
  const answersOf = (messages: readonly MessageData[]) => messages.filter((message) => message.role === "assistant").length;
  const start = (crash?: Crash) => runtime(agentId, scenario, store, shared, scenario.scripts.slice(answersOf(left?.messages ?? [])), crash);
  let streamId = "", left: Awaited<ReturnType<typeof read>> | undefined;
  let unknown = false, signalled = false, calls = 0, reached = 0;
  const runs: number[] = [], completed = new Map<string, unknown>();
  const go = ({ run, provider }: Awaited<ReturnType<typeof start>>) => left
    ? run({ kind: "recover", threadId, streamId })
    : run({ kind: "input", threadId, model: provider.ref, input: [MessageCodec.encode(new HumanMessage(PROMPT))] }, (id) => { streamId = id; });

  for (const crash of crashes) {
    const { process, provider, agent, ...rest } = await start(crash);
    // Only failing writes may end a run with an error.
    await Promise.race([process.gone, go({ process, provider, agent, ...rest }).catch((error) => { if (!process.failing) throw error; })]);
    const lost = process.lost || process.failing;
    process.lost = true;
    // A real lost process takes its ids with it; the recovery runs the same Agent.
    agent["releaseId"]();
    // What was already on its way when the process was lost settles here.
    await nextMacrotask();
    // Stands in for the lease's expiry.
    for (const lease of process.leases) await store.ownership.release(lease).catch(() => { });
    if (!lost) return reached;
    reached++;

    const before = left;
    left = await read();
    // Lost before the input was accepted: nothing is stored, and there is nothing to recover.
    if (!left.stream) {
      expect(left.messages).toEqual([]);
      return reached;
    }
    signalled ||= await signalStored(store, threadId);
    calls += provider.calls.length;
    runs.push(...process.runs);
    // An accepted message is stored, and an event claims only what is stored.
    expect(line(left.messages[0]!)).toBe("user:" + PROMPT);
    for (const id of process.claimed.messages) expect(left.messages.map((message) => message.id)).toContain(id);
    for (const id of process.claimed.checkpoints) expect(await store.checkpoints.get(id)).not.toBeNull();
    // A model call or a tool run that began is visible as one.
    expect(left.attempts.filter((attempt) => attempt.purpose === "primary").length).toBeGreaterThanOrEqual(calls);
    for (const index of process.runs)
      expect(left.tools.find((tool) => tool.arguments.index === index)).toMatchObject({ startedAt: expect.any(String) });
    // Of two parallel calls, the second finishes and is stored first, unless it waits for an answer.
    const finished = left.tools.filter((tool) => tool.result);
    if (parallel(scenario) && !scenario.suspendIn && crash.at !== "failing-writes" && process.runs.length === 2 && finished.length === 1)
      expect(finished[0]!.arguments.index).toBe(1);
    // Once an outcome is unknown nothing runs any more.
    if (unknown) expect([process.runs, provider.calls]).toEqual([[], []]);
    else unknown = left.tools.some((tool) => (tool.status === "running" || tool.status === "interrupted") && !tool.result);
    // No hook runs while a tool does, and what a hook follows is stored: a loss inside one never leaves an unknown outcome.
    if (HOOK_CRASHES.includes(crash.at as HookName)) expect(unknown).toBe(false);
    if (before && before.stream.status !== "failed") expect(left.messages.slice(0, before.messages.length)).toEqual(before.messages);
    for (const turn of left.turns) if (turn.status === "completed" && !completed.has(turn.id)) completed.set(turn.id, turn);
    // Ended for good: there is no recovery to lose.
    if (left.stream.endedAt && left.stream.status !== "failed") break;
  }

  const last = await start();
  try {
    const recovery = go(last);
    if (left!.stream.endedAt && left!.stream.status !== "failed") await expect(recovery).rejects.toMatchObject({ code: "AlreadyTerminal" });
    else await recovery;
    const end = await read();
    runs.push(...last.process.runs);
    // A decision that is stored is not asked for again.
    expect(shared.repeated).toEqual([]);
    // A completed turn stays as it was stored.
    for (const [id, turn] of completed) expect(end.turns.find((entry) => entry.id === id)).toEqual(turn);
    expect(end.attempts.filter((attempt) => attempt.status === "running" || !attempt.endedAt)).toEqual([]);
    expect(new Set(end.messages.map((message) => message.id)).size).toBe(end.messages.length);
    expect(end.stream.outputMessageIds).toEqual(end.messages.filter((message) => message.role !== "user").map((message) => message.id));
    const kept = left!.stream.status === "failed" ? [] : left!.messages;
    expect(end.messages.slice(0, kept.length)).toEqual(kept);
    if (unknown) {
      expect(end.stream).toMatchObject({ status: "cancelled", reason: "ToolOutcomeUnknown" });
      expect(new Set(runs).size).toBe(runs.length);
      expect([last.process.runs, last.provider.calls]).toEqual([[], []]);
      expect(end.messages.slice(kept.length).every((message) => message.role === "tool")).toBe(true);
      expect(openToolCalls(end.messages).size).toBe(0);
      return reached;
    }
    // An accepted signal is not lost; one that never was accepted and is not sent again leaves its line and answer out.
    const history = scenario.signalIn && !signalled && !last.process.signalled ? ["user:ask", "assistant:answer"] : scenario.history;
    expect(end.messages.map(line)).toEqual(history);
    expect(runs.sort()).toEqual(scenario.runs);
    // An answer that is stored is not asked again; one that is not, once.
    const turns = answersOf(end.messages);
    expect(last.provider.calls).toHaveLength(turns - answersOf(left!.messages));
    // Every record reached the store in its final state.
    expect(end.stream).toMatchObject({ status: "completed", error: null, endedAt: expect.any(String) });
    expect(end.turns.map((turn) => [turn.index, turn.status, !!turn.endedAt]).sort())
      .toEqual(Array.from({ length: turns }, (_, index) => [index, "completed", true]));
    expect(end.turns.map((turn) => turn.assistantMessageId).sort())
      .toEqual(end.messages.filter((message) => message.role === "assistant").map((message) => message.id).sort());
    expect(end.attempts.filter((attempt) => attempt.purpose === "primary" && attempt.status === "succeeded")).toHaveLength(turns);
    for (const tool of end.tools) {
      expect(end.messages.find((message) => message.id === tool.resultMessageId)).toEqual(tool.result);
      expect(tool).toMatchObject({ status: expect.stringMatching(/succeeded|denied|failed/), endedAt: expect.any(String) });
    }
    return reached;
  } finally {
    await last.controller.dispose();
  }
}

/**
 * Loses the process at every occurrence of `at` in the scenario, one run each; with `then`, a second one at every
 * occurrence of `then` while it recovers from each. Returns the number of cases.
 */
export async function runCrashes(
  name: ScenarioName, at: Crash["at"], createStore: () => Promise<StorageBackend>, then?: Crash["at"],
): Promise<number> {
  let cases = 0;
  for (let n = 1; ; n++)
    for (let m = 1; ; m++) {
      const crashes = [{ at, n }, ...(then ? [{ at: then, n: m }] : [])];
      const reached = await loseAndRecover(SCENARIOS[name], createStore, crashes).catch((cause: unknown) => {
        throw new Error(`${name}, lost at ${crashes.map((crash) => crash.at + " " + crash.n).join(", then ")}`, { cause });
      });
      if (!reached) return cases;
      if (reached < crashes.length) break;
      cases++;
      if (!then) break;
    }
}

/** Hundreds of runs in one test: several seconds, more with other test files beside it. */
const TWO_LOSSES_TIMEOUT_MS = 60_000;
/** The scenarios are dealt out to this many test files, `crash-recovery-<part>.test.ts`, so that each part has its own worker. */
const PARTS = 4;

/** The tests of one part, over the memory backend. */
export function recoversAtAnyPoint(part: 1 | 2 | 3 | 4): void {
  const names = (Object.keys(SCENARIOS) as ScenarioName[]).filter((_, index) => index % PARTS === part - 1);
  const cases = names.flatMap((name) => [...COMMIT_CRASHES, ...HOOK_CRASHES].map((at) => ({ name, at })));
  it.each(cases)("$name, lost at $at", async ({ name, at }) => {
    const count = await runCrashes(name, at, async () => createMemoryBackend());
    // The matrix reached the point: tool hooks run only for a call, and tool.before only for one with valid input.
    const reached = !at.startsWith("tool.") || (SCENARIOS[name].history.some((entry) => typeof entry === "string" && entry.startsWith("assistant:work")) && !(at === "tool.before" && name === "a tool call with invalid input"));
    expect(count > 0).toBe(reached);
  });

  it.each(names)("%s, and lost again at any commit while it recovers", async (name) => {
    expect(await runCrashes(name, "lost-answer", async () => createMemoryBackend(), "next-write")).toBeGreaterThan(0);
  }, TWO_LOSSES_TIMEOUT_MS);
}
