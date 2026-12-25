import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { z } from "zod";
import { Agent, Controller, createTool, BeavoryError, type InterruptRecord, type ModelAdapter, type Plugin, type Stream } from "../src/index.js";
import { MockModel, type MockModelScript } from "../src/testing/mock-model.js";
import { createMemoryBackend } from "../src/state/memory-backend.js";
import type { CommitBatch, StorageBackend } from "../src/state/storage-ports.js";

/**
 * Ends executions at every point where they wait: before and after each storage call, in each model call and tool, and
 * from every awaited hook. Nothing here depends on time: an execution stops at gate number `at` until the actions started.
 * One test file per mode, so each runs in its own worker.
 */
type Mode = "controller" | "standalone" | "session";
/** `interrupted` ended because storage failed under its tool: only storage holds it. */
type Phase = "start" | "resume" | "waiting" | "recover" | "interrupted";
const atRest = (phase: Phase) => phase === "waiting" || phase === "interrupted";
/** `other` is an abort by another Session that selected the same Thread. */
type Action = "abort" | "other" | "handle" | "signal" | "shutdown";
/** The storage call number `at`, and `times` calls in all, fail before or after they take effect. */
type Fault = { at: number; times: number; after: boolean };

const ASK: MockModelScript = { toolCalls: [{ name: "ask", input: {} }] }, RUN: MockModelScript = { toolCalls: [{ name: "run", input: {} }] };
const SCRIPTS: Record<Phase, MockModelScript[]> = {
  start: [RUN, ASK], resume: [ASK, RUN, { text: "done" }], waiting: [ASK], recover: [{ error: new Error("provider down") }, RUN, { text: "done" }], interrupted: [RUN],
};
const NEXT: MockModelScript[] = [{ text: "next" }];
/** Every call that can delay or fail an execution or its cancel. */
const PORTS = ["threads", "checkpoints", "executions", "ownership", "commits"] as const;
const HOOKS = [
  "input.prepare", "thread.prepare", "thread.started", "stream.started", "stream.resumed", "turn.start", "model.start", "model.end", "tool.before", "tool.start", "tool.end",
  "checkpoint.committed", "message.committed", "stream.cancel", "stream.suspended", "stream.end", "stream.error",
];
const ENDED = /^(completed|stopped|failed|cancelled)/;
/** Only a hang takes this long. */
const HANG_MS = 3000;
/** The storage calls of a waiting execution's cancel; every other case passes more gates. */
const FEWEST_GATES = 14;

function settled(work: Promise<unknown>): Promise<string> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work.then(() => "ok", (error) => String(error?.code ?? error)),
    new Promise<string>((resolve) => { timer = setTimeout(resolve, HANG_MS, "HANG"); }),
  ]).finally(() => clearTimeout(timer));
}

export class Cell {
  /** A standalone Agent creates its own storage, once it starts. */
  private static standalone?: Cell;
  static adopt(backend: StorageBackend): StorageBackend { return Cell.standalone ? Cell.standalone.backend = Cell.standalone.gated(backend) : backend; }
  backend!: StorageBackend;
  readonly agent: Agent;
  readonly controller?: Controller;
  /** The gate the execution stops at, counted from `arm()`. */
  private stopAt = Infinity;
  private passed = 0;
  private stopped = Promise.withResolvers<boolean>();
  private open = Promise.withResolvers<void>();
  private fault?: Fault;
  /** Since `arm()`, the execution started to store a question: from here on a call's signal does nothing. */
  asking = false;
  private calls = 0;
  /** The storage calls that failed. */
  readonly failed: string[] = [];
  /** Stops the execution in its first tool. */
  stopInTool = false;
  /** Called by the hook dispatch number `stopAt`. */
  inHook?: () => Promise<void>;
  /** The execution of each tool that ran. */
  private readonly ran: string[] = [];
  tools(streamId: string): number { return this.ran.filter((id) => id === streamId).length; }
  disposed = false;
  constructor(readonly mode: Mode, readonly phase: Phase, hooked = false) {
    if (mode === "standalone") Cell.standalone = this;
    else this.backend = this.gated(createMemoryBackend());
    const mock = new MockModel([...SCRIPTS[phase], ...NEXT]), gate = () => this.gate();
    const model: ModelAdapter = {
      ref: mock.ref, validate: (request) => mock.validate(request),
      async *stream(request, context) { await gate(); yield* mock.stream(request, context); },
    };
    const ask = createTool({
      name: "ask", description: "Ask", inputSchema: z.object({}), payloadSchema: z.json(), responseSchema: z.object({ a: z.number() }),
      execute: (_input, context) => context.suspend({ q: 1 }), resume: (_answer, _input, { streamId }) => { this.ran.push(streamId); return "answered"; },
    });
    const run = createTool({
      name: "run", description: "Run", inputSchema: z.object({}), execute: async (_input, { streamId }) => {
        this.ran.push(streamId);
        if (this.stopInTool) {
          this.stopped.resolve(true);
          await this.open.promise;
        }
        await gate();
        if (this.phase === "interrupted" && this.ran.length === 1) throw new BeavoryError("StorageUnavailable", "storage down");
        return "ran";
      },
    });
    this.agent = new Agent({ id: randomUUID(), model, tools: { ask, run } });
    if (mode === "standalone") return;
    const plugin: Plugin = {
      id: "cell", setup: (beavory) => {
        beavory.storage.register(this.backend);
        beavory.defer(() => { this.disposed = true; });
      },
    };
    const hooks: Plugin = {
      id: "hooks", setup: (beavory) => {
        for (const name of HOOKS) beavory.hook(name as "stream.end", async () => { if (this.inHook && this.passed++ === this.stopAt) await this.inHook(); });
      },
    };
    this.controller = new Controller({ id: randomUUID(), agent: this.agent, plugins: [plugin, ...(hooked ? [hooks] : [])] });
  }
  private gated(backend: StorageBackend): StorageBackend {
    for (const name of PORTS) {
      const port = backend[name] as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      for (const [method, original] of Object.entries(port))
        port[method] = async (...args) => {
          const { fault } = this, call = fault && this.calls++, failing = fault && call! >= fault.at && call! < fault.at + fault.times;
          if (failing) this.failed.push(`${name}.${method}`);
          if (method === "commit" && (args[0] as CommitBatch).checkpoint.cause === "Suspended") this.asking = true;
          await this.gate();
          if (failing && !fault!.after) throw new Error("storage down");
          const value = await original.apply(port, args);
          if (failing) throw new Error("answer lost");
          // After a read nothing has changed: the next gate covers it.
          if (name === "commits" || name === "ownership") await this.gate();
          return value;
        };
    }
    // Read once more after the Controller is disposed.
    backend.close = async () => { };
    return backend;
  }
  private async gate(): Promise<void> {
    if (this.inHook || this.passed++ !== this.stopAt) return;
    this.stopped.resolve(true);
    await this.open.promise;
  }
  arm(at: number): void { this.asking = false; this.passed = 0; this.stopAt = at; }
  /** Whether the execution reached the gate before `work` ended. */
  reached(work: Promise<unknown>): Promise<boolean> { return Promise.race([this.stopped.promise, work.then(() => false, () => false)]); }
  release(): void { this.stopAt = Infinity; this.open.resolve(); }
  setFault(fault?: Fault): void { this.calls = 0; this.fault = fault; }
  async stored(threadId: string, streamId: string): Promise<string> {
    const stream = await this.backend.executions.get("streams", streamId, { threadId });
    return stream ? `${stream.status}:${stream.reason}` : "none";
  }
  /** Until no execution and no cancel is left. */
  async idle(): Promise<void> {
    const { jobs, canceling } = this.agent as unknown as { jobs: Map<Promise<void>, unknown>; canceling: Map<string, { done: Promise<void> }> };
    while (jobs.size || canceling.size) await Promise.allSettled([...jobs.keys(), ...[...canceling.values()].map(({ done }) => done)]);
  }
  /** The Agent's maps that still hold something of an execution that ended, or of any call that is over. */
  left(ended: string | null): string {
    const maps = this.agent as unknown as Record<string, Map<unknown, unknown>>;
    return [...["active", "admitting", "jobs", "canceling", "hooksRunning"].filter((name) => maps[name]!.size), ...["suspendedHandles", "reservedStreamIds"].filter((name) => ended && maps[name]!.has(ended))].join();
  }
}

type Session = Awaited<ReturnType<Controller["createSession"]>>;
/** One execution brought to `phase`, and the ways to end it. */
async function begin(cell: Cell) {
  await cell.controller?.initialize();
  const { mode, phase, agent } = cell, signal = new AbortController();
  let threadId = "", streamId = "", stream: Stream | undefined, run: () => Promise<unknown>, session: Session | undefined, other: Session | undefined;
  const outcomes: string[] = [];
  const follow = async (next: Stream) => {
    stream = next;
    threadId = next.threadId;
    let interrupt: InterruptRecord | null = null;
    for await (const event of next as AsyncIterable<any>) {
      if (event.type === "stream.end" || event.type === "stream.suspended") outcomes.push(event.payload.status);
      if (event.type === "stream.error") outcomes.push(event.payload.error.code);
      if (event.type === "stream.suspended") interrupt = event.payload.interrupt;
    }
    return interrupt as InterruptRecord | null;
  };
  if (mode === "session") {
    session = await cell.controller!.createSession();
    threadId = (await session.thread.create()).id;
    other = await cell.controller!.createSession();
    await other.thread.switch(threadId);
    const input = async () => { ({ streamId } = await session!.followUp("question", phase === "waiting" ? { signal: signal.signal } : {})); await cell.idle(); };
    if (phase !== "start") await input();
    const interrupt = session.state.get().interrupt!;
    run = phase === "start" ? input : atRest(phase) ? async () => { }
      : async () => {
        await (phase === "resume" ? session!.resume({ interrupt, value: { a: 1 } }) : session!.recover({ streamId })).catch(() => { });
        await cell.idle();
      };
  } else {
    streamId = randomUUID();
    const input = () => follow(agent.stream("question", { id: streamId, ...(phase === "start" || phase === "waiting" ? { signal: signal.signal } : {}) }) as Stream);
    const interrupt = phase === "start" ? null : await input();
    if (phase !== "start") await cell.idle();
    if (cell.controller && (phase === "resume" || atRest(phase))) {
      other = await cell.controller.createSession();
      await other.thread.switch(threadId);
    }
    run = phase === "start" ? input : atRest(phase) ? async () => { }
      : () => follow((phase === "resume" ? agent.stream({ resume: { interrupt: interrupt!, value: { a: 1 } } } as never, { signal: signal.signal } as never)
        : agent.stream({ recover: { threadId, streamId } } as never, { signal: signal.signal } as never)) as Stream);
  }
  outcomes.length = 0;
  const act = async (action: Action, reason: string): Promise<void> => {
    if (action === "abort") await (session ? session.abort({ reason }) : agent.abort(streamId, { reason }));
    else if (action === "other") await other!.abort({ reason });
    else if (action === "handle") stream!.abort(reason);
    else if (action === "signal") signal.abort(reason);
    else await (cell.controller?.dispose() ?? agent.shutdown());
  };
  /** Sends input as the Session whose abort has resolved; answers how it ended, once that Session has nothing left to do. */
  const send = async (action: Action): Promise<() => Promise<string>> => {
    const from = action === "other" ? other! : session!, { streamId: sent } = await from.followUp("again");
    return async () => {
      for (const until = Date.now() + HANG_MS; !from.isIdle() && Date.now() < until;) await new Promise((resolve) => setImmediate(resolve));
      return from.isIdle() ? cell.stored(threadId, sent) : "queued";
    };
  };
  return { run, act, send, session, outcomes, ids: () => ({ threadId, streamId }) };
}

/** What a finished cell must look like; answers what is wrong. */
async function check(cell: Cell, started: Awaited<ReturnType<typeof begin>>, actions: readonly Action[], results: readonly string[], toolsAtAnswer: number, awaitedInHook: boolean, late = false): Promise<string[]> {
  const wrong: string[] = [], { threadId, streamId } = started.ids(), shut = actions.includes("shutdown");
  await settled(cell.idle());
  // A standalone Agent stores nothing before its execution suspends.
  const found = streamId && cell.backend ? await cell.stored(threadId, streamId) : null, stored = found === "none" && !cell.controller ? null : found, ended = stored ? ENDED.test(stored) || stored === "none" : !started.outcomes.includes("suspended");
  if (results.includes("HANG")) wrong.push("hangs");
  const [first] = actions, accepted = results[0] === "ok";
  if ((first === "abort" || first === "other") && !shut) {
    if (accepted && stored && !ended) wrong.push("accepted, but stored " + stored);
    if (accepted && cell.tools(streamId) > toolsAtAnswer) wrong.push("a tool started after the answer");
    if (!accepted && !["AlreadyTerminal", "StreamNotFound"].includes(results[0]!)) wrong.push("rejects with " + results[0]);
    if (!accepted && stored && !ended) wrong.push("refused, but stored " + stored);
  }
  if (late && actions.length === 1 && stored !== "suspended:null") wrong.push("ends the question, stored " + stored);
  // Aborted before a continuation is admitted, the handle ends only that call.
  if ((first === "handle" || first === "signal") && actions.length === 1 && !late && stored && !ended && !started.outcomes.includes("Cancelled")) wrong.push("lost, stored " + stored);
  // Of two that look in storage first, the one that reaches the execution first gives the reason.
  if (stored?.startsWith("cancelled") && first !== "shutdown" && !actions.includes("other") && cell.phase !== "interrupted" && !started.outcomes.includes("Cancelled") && !stored.endsWith(late ? ":second" : ":first")) wrong.push("records " + stored);
  const left = cell.left(stored && ended ? streamId : null);
  if (left) wrong.push("leaves " + left);
  if (stored && stored !== "none") {
    const lease = await settled(cell.backend.ownership.acquire({ threadId, ownerToken: "probe", ttlMs: 1000 }).then((held) => cell.backend.ownership.release(held)));
    if (lease !== "ok" && !awaitedInHook) wrong.push("keeps the lease: " + lease);
  }
  if (await settled(cell.controller?.dispose() ?? cell.agent.shutdown()) !== "ok") wrong.push("does not dispose");
  if (cell.controller && !cell.disposed) wrong.push("never disposes its plugins");
  return wrong;
}

const SINGLE: Action[][] = [["abort"], ["other"], ["handle"], ["signal"], ["shutdown"]];
const PAIRS: Action[][] = [
  ["abort", "abort"], ["abort", "other"], ["other", "abort"], ["abort", "handle"], ["handle", "abort"], ["abort", "signal"], ["signal", "abort"], ["abort", "shutdown"],
];
const NAMES = ["first", "second"] as const;
/** Another Session finds nothing to abort before the execution is active. */
function allowed(mode: Mode, phase: Phase, actions: readonly Action[]): boolean {
  // Stays stored as waiting, so there is nothing to end.
  if (atRest(phase) && mode !== "standalone" && actions[0] === "shutdown") return false;
  // Its call is over: the handle and the signal end nothing.
  if (phase === "interrupted" && (actions.includes("handle") || actions.includes("signal"))) return false;
  return actions.every((action) => action === "abort" || action === "shutdown" || (action === "other" ? mode !== "standalone" && (phase === "resume" || atRest(phase)) : mode !== "session" || (action === "signal" && phase === "waiting")));
}
const ANSWERED = /^(completed|suspended)/;

/** One test each: every phase with every way to end it. */
export const cases = (mode: Mode, phases: readonly Phase[]) => phases.flatMap((phase) =>
  [...SINGLE, ...PAIRS].filter((actions) => allowed(mode, phase, actions)).map((actions) => ({ phase, actions, by: actions.join("+") })));

/** Acts at every gate of the execution; one that waits has none, so the second action comes at every gate of the first. */
export async function endsAtEveryGate(mode: Mode, phase: Phase, given: readonly Action[]): Promise<void> {
  // The signal of a call does nothing to the question it left, so what follows it ends the execution as if it came first.
  const ignored = phase === "waiting" && given[0] === "signal", actions = ignored ? given.slice(1) : given;
  if (ignored) {
    const cell = new Cell(mode, phase), started = await begin(cell);
    await started.act("signal", "ignored");
    await cell.idle();
    const { threadId, streamId } = started.ids();
    expect(await cell.stored(threadId, streamId)).toBe("suspended:null");
    expect(cell.controller?.diagnostics ?? []).toEqual([]);
    await (cell.controller?.dispose() ?? cell.agent.shutdown());
    if (!actions.length) return;
  }
  const wrong: string[] = [];
  let cells = 0;
  for (let at = 0; ; at++) {
    const cell = new Cell(mode, phase), started = await begin(cell);
    let tools = 0;
    const act = (action: Action, index: number) => settled(started.act(action, NAMES[index]!).finally(() => { if (!index) tools = cell.tools(started.ids().streamId); }));
    if (ignored) await started.act("signal", "ignored");
    cell.arm(at);
    const results = atRest(phase) ? [act(actions[0]!, 0)] : [];
    const running = atRest(phase) ? results[0]!.then(() => cell.idle()) : started.run();
    running.catch(() => { });
    if (!await cell.reached(running)) {
      cell.release();
      await (cell.controller?.dispose() ?? cell.agent.shutdown());
      break;
    }
    // The Session has no execution to end before its input is queued.
    if (mode === "session" && phase === "start" && !started.session!.followUp.count() && started.session!.isIdle()) {
      cell.release();
      await running;
      await cell.controller!.dispose();
      continue;
    }
    const late = cell.asking && actions[0] === "signal";
    actions.slice(results.length).forEach((action) => results.push(act(action, results.length)));
    for (let turn = 0; turn < 3; turn++) await null;
    cell.release();
    const answers = await Promise.all(results), name = `gate ${at}`;
    const last = actions.at(-1)!, next = (mode === "session" || last === "other") && !actions.includes("shutdown") && answers.every((answer) => answer === "ok") ? await started.send(last) : undefined;
    if (await settled(running) === "HANG") answers.push("HANG");
    await settled(cell.idle());
    const sent = await next?.();
    if (sent && !ANSWERED.test(sent)) wrong.push(`${name}: the next input ends ${sent}`);
    for (const problem of await check(cell, started, actions, answers, tools, false, late)) wrong.push(`${name}: ${problem} (${answers})`);
    cells++;
  }
  expect(wrong).toEqual([]);
  expect(cells).toBeGreaterThanOrEqual(FEWEST_GATES);
}

/** Acts in every awaited hook of the execution; for one that waits, in those of its cancel. */
export async function endsFromEveryHook(mode: Mode, phase: Phase, action: "abort" | "other" = "abort"): Promise<void> {
  const wrong: string[] = [];
  let cells = 0;
  for (let at = 0; ; at++) {
    const cell = new Cell(mode, phase, true), started = await begin(cell);
    let answer: string | undefined, tools = 0, next: (() => Promise<string>) | undefined;
    cell.arm(at);
    cell.inHook = async () => {
      answer = await settled(started.act(action, "first"));
      tools = cell.tools(started.ids().streamId);
      // While the Session's own abort still waits for this hook, that one drops what is sent.
      if (action === "other" || (mode === "session" && started.ids().streamId && !atRest(phase))) next = await started.send(action);
    };
    const run = await settled(atRest(phase) ? started.act("abort", "first") : started.run());
    await settled(cell.idle());
    cell.inHook = undefined;
    if (answer === undefined) {
      await cell.controller!.dispose();
      break;
    }
    const sent = await next?.();
    if (sent && !ANSWERED.test(sent)) wrong.push(`in hook ${at}: the next input ends ${sent}`);
    for (const problem of await check(cell, started, [action], [run === "HANG" ? run : answer], tools, true)) wrong.push(`in hook ${at}: ${problem} (${answer})`);
    cells++;
  }
  expect(wrong).toEqual([]);
  expect(cells).toBeGreaterThan(3);
}

/** Fails every storage call of a cancel, once or for good, before or after it takes effect: the abort answers what is stored. */
export async function answersWhatIsStored(mode: Mode, running: boolean): Promise<void> {
  const wrong: string[] = [];
  let cells = 0;
  for (const times of [1, Infinity])
    for (const after of [false, true])
      for (let at = 0; ; at++) {
        const cell = new Cell(mode, running ? "start" : "waiting"), started = await begin(cell), name = `${running ? "running" : "waiting"}, call ${at} ${after ? "answer lost" : "fails"} ${times === 1 ? "once" : "for good"}`;
        cell.stopInTool = running;
        const run = started.run();
        run.catch(() => { });
        if (running) await cell.reached(run);
        const first = settled(started.act("abort", "first"));
        cell.setFault({ at, times, after });
        cell.release();
        const answer = await first;
        if (await settled(run) === "HANG") wrong.push(name + ": the run hangs");
        await settled(cell.idle());
        cell.setFault();
        const { threadId, streamId } = started.ids(), stored = await cell.stored(threadId, streamId), says = (problem: string) => wrong.push(`${name} (${cell.failed}): ${problem} (${answer}, ${stored})`);
        if (answer === "HANG") says("hangs");
        if (answer === "ok" && !ENDED.test(stored)) says("accepted, but not stored");
        if (answer !== "ok" && ENDED.test(stored) && !after) says("refused, but stored");
        // A lease whose release failed, or whose owner never learned that it holds it, expires.
        const free = !cell.failed.some((method) => method.startsWith("ownership."));
        if (free && !running && !ENDED.test(stored)) {
          const again = await settled(started.act("abort", "first"));
          if (again !== "ok" || !(await cell.stored(threadId, streamId)).startsWith("cancelled:first")) says("a second abort answers " + again);
        }
        if (free && ENDED.test(await cell.stored(threadId, streamId))) {
          const next = started.session ?? await cell.controller!.createSession();
          if (!started.session) await next.thread.switch(threadId);
          await next.followUp("again").then(() => cell.idle(), () => { });
          // A cancelled run left its second script, which asks.
          if (!["completed", "suspended"].includes(next.state.get().status)) says("the next input ends " + next.state.get().status);
        }
        if (await settled(cell.controller!.dispose()) !== "ok") says("does not dispose");
        if (!cell.disposed) says("never disposes its plugins");
        cells++;
        if (!cell.failed.length) break;
      }
  expect(wrong).toEqual([]);
  expect(cells).toBeGreaterThan(10);
}
