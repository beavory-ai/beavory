import { randomUUID } from "node:crypto";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import { expect } from "vitest";
import { z } from "zod";
import { Agent, type ExecutionRequest } from "../../src/agent.js";
import { Controller } from "../../src/controller.js";
import { errorFromInfo, TessarError } from "../../src/errors.js";
import type { ToolDecision } from "../../src/events/type.js";
import { defineInterruption } from "../../src/engine/interrupt.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { HumanMessage, type MessageData } from "../../src/messages/message.js";
import type { Plugin } from "../../src/plugins/context.js";
import type { CommitBatch, Lease, StorageBackend } from "../../src/state/storage-ports.js";
import { ThreadService } from "../../src/state/threads.js";
import { MockModel, type MockModelScript } from "../../src/testing/mock-model.js";
import { defineTool } from "../../src/tools/tool.js";

/**
 * How a process is lost at commit `n`: `next-write` stops it as late as possible, `lost-answer` as early as possible
 * (the commit is stored, its answer never arrives), and `failing-writes` keeps it running while every later commit fails.
 */
export const COMMIT_CRASHES = ["next-write", "lost-answer", "failing-writes"] as const;
export const HOOK_CRASHES = [
  "stream.before", "turn.start", "model.select", "context.prepare", "turn.end", "turn.decision",
  "tool.prepare", "tool.before", "tool.result",
] as const;
type HookName = (typeof HOOK_CRASHES)[number];
type Crash = { at: (typeof COMMIT_CRASHES)[number] | HookName; n: number };

const PROMPT = "ask";
const SIGNAL = "hurry";
/** Event-loop turns a sent signal gets to be stored; it never is when writes fail. */
const SIGNAL_TURNS = 20;
const ANSWER: MockModelScript = { text: "answer" };
const work = (...indexes: unknown[]): MockModelScript => ({
  toolCalls: indexes.map((index) => ({ name: "work", input: { index, prepared: 0 } as never })),
});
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
} satisfies Record<string, Scenario>;
export type ScenarioName = keyof typeof SCENARIOS;

const Approval = defineInterruption({ id: "approve", version: 1, responseSchema: z.object({}), resolve: () => ({ decision: "allow" as const }) });

const line = (message: MessageData) => message.role + ":" + message.content.map((part) =>
  part.type === "text" ? part.text : part.type === "tool-call" ? part.toolName : part.type).join(",");

/** Whether an accepted signal is stored, still pending or as a message. */
async function signalStored(store: StorageBackend, threadId: string): Promise<boolean> {
  const { state, execution } = (await store.checkpoints.get((await store.threads.get(threadId))!.currentCheckpointId))!;
  return [...state.messages, ...(execution?.pendingSignals ?? [])].some((message) => line(message) === "user:" + SIGNAL);
}

/** One process over a shared store. Once lost, nothing it still runs has an effect: every store call, tool and hook hangs. */
function startProcess(store: StorageBackend, crash?: Crash) {
  const gone = Promise.withResolvers<void>();
  const never = new Promise<never>(() => { });
  const process = {
    lost: false, signalled: false, commits: 0, hooks: 0, runs: [] as number[],
    /** Tool calls whose `tool.before` was asked, by index. */
    asked: [] as unknown[],
    /** What the committed events claimed is stored. */
    claimed: { messages: [] as string[], checkpoints: [] as string[] },
    leases: [] as Lease[], gone: gone.promise,
    lose() { process.lost = true; gone.resolve(); return never; },
  };
  const commit = async (batch: CommitBatch, lease: Lease) => {
    const last = crash?.n === process.commits;
    if (last && crash?.at === "next-write") return process.lose();
    if (last && crash?.at === "failing-writes") throw new TessarError("StorageUnavailable", "write lost");
    const receipt = await store.commits.commit(batch, lease);
    process.commits++;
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
    return await result();
  };
  return { process, backend, inside, never };
}

async function runtime(agentId: string, scenario: Scenario, store: StorageBackend, scripts: readonly MockModelScript[], crash?: Crash) {
  const { process, backend, inside, never } = startProcess(store, crash);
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
    setup(tessar) {
      tessar.interruptions.register(Approval);
      const allow = () => scenario.decide ? { decision: "allow" as const } : undefined;
      tessar.hook("stream.before", () => inside("stream.before", allow));
      tessar.hook("turn.start", (_event, context) => inside("turn.start", () => signal("turn.start", context)));
      tessar.hook("model.select", () => inside("model.select", allow));
      tessar.hook("context.prepare", () => inside("context.prepare", () => undefined));
      tessar.hook("turn.end", (_event, context) => inside("turn.end", () => signal("turn.end", context)));
      tessar.hook("turn.decision", () => inside("turn.decision", allow));
      tessar.hook("tool.prepare", ({ payload }) => inside("tool.prepare", () =>
        ({ ...payload, arguments: { ...payload.arguments, prepared: Number(payload.arguments.prepared) + 1 } })));
      tessar.hook("tool.before", ({ payload }, context) => inside("tool.before", () => {
        process.asked.push(payload.arguments.index);
        if (scenario.suspendIn === "tool.before" && payload.arguments.index === 1) return context.suspend(Approval);
        return scenario.decide?.(Number(payload.arguments.index));
      }));
      tessar.hook("tool.result", ({ payload }) => inside("tool.result", () =>
        ({ ...payload, content: [{ type: "text" as const, text: line(payload).slice("tool:".length) + "!" }] })));
      tessar.hook("model.recover", () => ({ decision: "retry" as const }));
      tessar.hook("message.committed", ({ payload }) => { if (!process.lost) process.claimed.messages.push(payload.message.id); });
      tessar.hook("checkpoint.committed", ({ payload }) => { if (!process.lost) process.claimed.checkpoints.push(payload.checkpointId); });
    },
  };
  const tool = defineTool({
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
      else if (crash && crash.at !== "failing-writes" && scenario.runs.length > 1) {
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
      { id: "storage", setup(tessar) { tessar.storage.register(backend); } },
      { id: "provider", setup(tessar) { tessar.models.register({ id: provider.ref.providerId, create: (id) => provider.withModel(id) }); } },
      plugin,
    ],
  });
  await controller.initialize();
  /** Runs a request, then answers the suspension it ended at, if any. */
  const run = async (request: ExecutionRequest, admitted?: (streamId: string) => void) => {
    const { threadId } = request, stream = agent.admit(request);
    admitted?.(stream.id!);
    for await (const event of stream) if (event.type === "stream.error") throw errorFromInfo(event.payload.error);
    const interruptId = (await controller.queries.snapshot(threadId)).execution?.pendingInterruptId;
    if (interruptId) await run({ kind: "resume", threadId, interruptId, value: {} });
  };
  return { process, provider, agent, controller, run };
}

/** Loses a process at `crash`, checks what it left behind, recovers in a new one and checks the end. False when the run ended before the crash. */
async function crashAndRecover(scenario: Scenario, createStore: () => Promise<StorageBackend>, crash: Crash): Promise<boolean> {
  const store = await createStore(), agentId = randomUUID();
  const first = await runtime(agentId, scenario, store, scenario.scripts, crash);
  const thread = await new ThreadService(store).create();
  let streamId = "";
  const running = first.run({
    kind: "input", threadId: thread.id, model: first.provider.ref, input: [MessageCodec.encode(new HumanMessage(PROMPT))],
  }, (id) => { streamId = id; });
  const failed = await Promise.race([first.process.gone, running.then(() => false, () => true)]);
  const reached = first.process.lost || failed === true;
  first.process.lost = true;
  // A real lost process takes its ids with it; the recovery runs the same Agent.
  first.agent["releaseId"]();
  // What was already on its way when the process was lost settles here.
  await nextMacrotask();
  // Stands in for the lease's expiry.
  for (const lease of first.process.leases) await store.ownership.release(lease).catch(() => { });

  const target = { threadId: thread.id };
  const head = async () => (await store.checkpoints.get((await store.threads.get(thread.id))!.currentCheckpointId))!;
  const read = async () => ({
    messages: (await head()).state.messages,
    stream: (await store.executions.get("streams", streamId, target))!,
    turns: await store.executions.listRecords("turns", thread.id),
    attempts: await store.executions.listRecords("model_attempts", thread.id),
    tools: await store.executions.listRecords("tool_executions", thread.id),
  });
  const left = { ...await read(), decided: [] as unknown[] };
  const cursor = (await head()).execution?.handlerCursor;
  if (cursor?.eventId === "tool.before" && cursor.decisions.length) left.decided.push((cursor.payload as { arguments: { index: number } }).arguments.index);
  for (const tool of left.tools) if (tool.policyDecision) left.decided.push(tool.arguments.index);
  const signalled = await signalStored(store, thread.id);
  const answers = left.messages.filter((message) => message.role === "assistant").length;
  const unknown = left.tools.some((tool) => tool.status === "running" && !tool.result);
  // An accepted message is stored, and an event claims only what is stored.
  expect(line(left.messages[0]!)).toBe("user:" + PROMPT);
  for (const id of first.process.claimed.messages) expect(left.messages.map((message) => message.id)).toContain(id);
  for (const id of first.process.claimed.checkpoints) expect(await store.checkpoints.get(id)).not.toBeNull();
  // A model call or a tool run that began is visible as one.
  expect(left.attempts).toHaveLength(Math.max(first.provider.calls.length, left.attempts.length));
  for (const index of first.process.runs)
    expect(left.tools.find((tool) => tool.arguments.index === index)).toMatchObject({ startedAt: expect.any(String) });
  // Of two parallel calls, the second finishes and is stored first, unless it waits for an answer.
  const finished = left.tools.filter((tool) => tool.result);
  if (!scenario.suspendIn && crash.at !== "failing-writes" && first.process.runs.length === 2 && finished.length === 1)
    expect(finished[0]!.arguments.index).toBe(1);
  // No hook runs while a tool does, and what a hook follows is stored: a loss inside one never leaves an unknown outcome.
  if (HOOK_CRASHES.includes(crash.at as HookName)) expect(unknown).toBe(false);

  const next = await runtime(agentId, scenario, store, scenario.scripts.slice(answers));
  try {
    const recovery = next.run({ kind: "recover", threadId: thread.id, streamId });
    if (left.stream.endedAt) await expect(recovery).rejects.toMatchObject({ code: "AlreadyTerminal" });
    else await recovery;
    const end = await read();
    // A decision that is stored is not asked for again.
    for (const index of left.decided) expect(next.process.asked).not.toContain(index);
    const runs = [...first.process.runs, ...next.process.runs].sort();
    // An accepted signal is not lost; one that never was accepted and is not sent again leaves its line and answer out.
    const history = scenario.signalIn && !signalled && !next.process.signalled ? ["user:ask", "assistant:answer"] : scenario.history;
    const turns = history.filter((entry) => typeof entry === "string" && entry.startsWith("assistant:")).length;
    // An answer that is stored is not asked again; one that is not, once.
    expect(next.provider.calls).toHaveLength(unknown ? 0 : turns - answers);
    expect(new Set(end.messages.map((message) => message.id)).size).toBe(end.messages.length);
    expect(end.messages.slice(0, left.messages.length)).toEqual(left.messages);
    expect(end.stream.outputMessageIds).toEqual(end.messages.filter((message) => message.role !== "user").map((message) => message.id));
    if (unknown) {
      expect(end.stream).toMatchObject({ status: "cancelled", reason: "ToolOutcomeUnknown" });
      expect(new Set(runs).size).toBe(runs.length);
      expect(next.process.runs).toEqual([]);
      expect(end.messages.map((message) => message.role)).toEqual(["user", "assistant", ...left.tools.map(() => "tool")]);
      return reached;
    }
    expect(end.messages.map(line)).toEqual(history);
    expect(runs).toEqual(scenario.runs);
    // Every record reached the store in its final state.
    expect(end.stream).toMatchObject({ status: "completed", error: null, endedAt: expect.any(String) });
    expect(end.turns.map((turn) => [turn.index, turn.status, !!turn.endedAt]).sort())
      .toEqual(Array.from({ length: turns }, (_, index) => [index, "completed", true]));
    expect(end.turns.map((turn) => turn.assistantMessageId).sort())
      .toEqual(end.messages.filter((message) => message.role === "assistant").map((message) => message.id).sort());
    expect(end.attempts.filter((attempt) => attempt.status === "succeeded")).toHaveLength(turns);
    expect(end.attempts.every((attempt) => ["succeeded", "interrupted", "failed"].includes(attempt.status) && attempt.endedAt)).toBe(true);
    for (const tool of end.tools) {
      expect(end.messages.find((message) => message.id === tool.resultMessageId)).toEqual(tool.result);
      expect(tool).toMatchObject({ status: expect.stringMatching(/succeeded|denied|failed/), endedAt: expect.any(String) });
    }
    return reached;
  } finally {
    await next.controller.dispose();
  }
}

/** Loses the process at every occurrence of `at` in the scenario, one run each. Returns the number of cases. */
export async function runCrashes(name: ScenarioName, at: Crash["at"], createStore: () => Promise<StorageBackend>): Promise<number> {
  for (let n = 1; ; n++) {
    try {
      if (!(await crashAndRecover(SCENARIOS[name], createStore, { at, n }))) return n - 1;
    } catch (error) {
      throw new Error(`${name}, lost at ${at} ${n}`, { cause: error });
    }
  }
}
