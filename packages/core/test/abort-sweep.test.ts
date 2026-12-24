import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import { Agent, Controller, defineTool, type InterruptRecord, type ModelAdapter, type Plugin, type Stream } from "../src/index.js";
import { MockModel, type MockModelScript } from "../src/testing/mock-model.js";
import { createMemoryBackend } from "../src/state/memory-backend.js";
import type { StorageBackend } from "../src/state/storage-ports.js";

/**
 * Ends executions at every point where they wait: before and after each storage call, in each model call and tool, and
 * from every awaited hook. Nothing here depends on time: an execution stops at gate number `at` until the actions started.
 */
type Mode = "controller" | "standalone" | "session";
type Phase = "start" | "resume" | "waiting" | "recover";
type Action = "abort" | "handle" | "signal" | "shutdown";
/** The storage call number `at`, and `times` calls in all, fail before or after they take effect. */
type Fault = { at: number; times: number; after: boolean };

const ASK: MockModelScript = { toolCalls: [{ name: "ask", input: {} }] }, RUN: MockModelScript = { toolCalls: [{ name: "run", input: {} }] };
const SCRIPTS: Record<Phase, MockModelScript[]> = {
  start: [RUN, ASK], resume: [ASK, RUN, { text: "done" }], waiting: [ASK], recover: [{ error: new Error("provider down") }, RUN, { text: "done" }],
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

function settled(work: Promise<unknown>): Promise<string> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work.then(() => "ok", (error) => String(error?.code ?? error)),
    new Promise<string>((resolve) => { timer = setTimeout(resolve, HANG_MS, "HANG"); }),
  ]).finally(() => clearTimeout(timer));
}

class Cell {
  readonly backend: StorageBackend;
  readonly agent: Agent;
  readonly controller?: Controller;
  /** The gate the execution stops at, counted from `arm()`. */
  private stopAt = Infinity;
  private passed = 0;
  private stopped = Promise.withResolvers<boolean>();
  private open = Promise.withResolvers<void>();
  private fault?: Fault;
  private calls = 0;
  /** The storage calls that failed. */
  readonly failed: string[] = [];
  /** Stops the execution in its first tool. */
  stopInTool = false;
  /** Called by the hook dispatch number `stopAt`. */
  inHook?: () => Promise<void>;
  tools = 0;
  disposed = false;
  constructor(readonly mode: Mode, readonly phase: Phase, script = SCRIPTS[phase]) {
    this.backend = this.gated(createMemoryBackend());
    const mock = new MockModel([...script, ...NEXT]), gate = () => this.gate();
    const model: ModelAdapter = {
      ref: mock.ref, validate: (request) => mock.validate(request),
      async *stream(request, context) { await gate(); yield* mock.stream(request, context); },
    };
    const ask = defineTool({
      name: "ask", description: "Ask", inputSchema: z.object({}), payloadSchema: z.json(), responseSchema: z.object({ a: z.number() }),
      execute: (_input, context) => context.suspend({ q: 1 }), resume: () => { this.tools++; return "answered"; },
    });
    const run = defineTool({
      name: "run", description: "Run", inputSchema: z.object({}), execute: async () => {
        this.tools++;
        if (this.stopInTool) {
          this.stopped.resolve(true);
          await this.open.promise;
        }
        await gate();
        return "ran";
      },
    });
    this.agent = new Agent({ id: randomUUID(), model, tools: { ask, run } });
    if (mode === "standalone") return;
    const plugin: Plugin = {
      id: "cell", setup: (tessar) => {
        tessar.storage.register(this.backend);
        tessar.defer(() => { this.disposed = true; });
      },
    };
    const hooks: Plugin = {
      id: "hooks", setup: (tessar) => {
        for (const name of HOOKS) tessar.hook(name as "stream.end", async () => { if (this.inHook && this.passed++ === this.stopAt) await this.inHook(); });
      },
    };
    this.controller = new Controller({ id: randomUUID(), agent: this.agent, plugins: [plugin, ...(script === SCRIPTS[phase] && Cell.hooked ? [hooks] : [])] });
  }
  static hooked = false;
  private gated(backend: StorageBackend): StorageBackend {
    for (const name of PORTS) {
      const port = backend[name] as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      for (const [method, original] of Object.entries(port))
        port[method] = async (...args) => {
          const { fault } = this, call = fault && this.calls++, failing = fault && call! >= fault.at && call! < fault.at + fault.times;
          if (failing) this.failed.push(`${name}.${method}`);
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
  arm(at: number): void { this.passed = 0; this.stopAt = at; }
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
  left(ended: boolean): string {
    const names = ["active", "admitting", "jobs", "canceling", "hooksRunning", ...(ended ? ["suspendedHandles", "reservedStreamIds"] : [])];
    return names.filter((name) => (this.agent as unknown as Record<string, Map<unknown, unknown>>)[name]!.size).join();
  }
}

/** One execution brought to `phase`, and the ways to end it. */
async function begin(cell: Cell) {
  await cell.controller?.initialize();
  const { mode, phase, agent } = cell, signal = new AbortController();
  let threadId = "", streamId = "", stream: Stream | undefined, run: () => Promise<unknown>, session: Awaited<ReturnType<Controller["createSession"]>> | undefined;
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
    const input = async () => { ({ streamId } = await session!.followUp("question")); await cell.idle(); };
    if (phase !== "start") await input();
    const interrupt = session.state.get().interrupt!;
    run = phase === "start" ? input : phase === "waiting" ? async () => { }
      : async () => {
        await (phase === "resume" ? session!.resume({ interrupt, value: { a: 1 } }) : session!.recover({ streamId })).catch(() => { });
        await cell.idle();
      };
  } else {
    streamId = randomUUID();
    const input = () => follow(agent.stream("question", { id: streamId, ...(phase === "start" || phase === "waiting" ? { signal: signal.signal } : {}) }) as Stream);
    const interrupt = phase === "start" ? null : await input();
    if (phase !== "start") await cell.idle();
    run = phase === "start" ? input : phase === "waiting" ? async () => { }
      : () => follow((phase === "resume" ? agent.stream({ resume: { interrupt: interrupt!, value: { a: 1 } } } as never, { signal: signal.signal } as never)
        : agent.stream({ recover: { threadId, streamId } } as never, { signal: signal.signal } as never)) as Stream);
  }
  outcomes.length = 0;
  const act = async (action: Action, reason: string): Promise<void> => {
    if (action === "abort") await (session ? session.abort({ reason }) : agent.abort(streamId, { reason }));
    else if (action === "handle") stream!.abort(reason);
    else if (action === "signal") signal.abort(reason);
    else await (cell.controller?.dispose() ?? agent.shutdown());
  };
  return { run, act, session, outcomes, ids: () => ({ threadId, streamId }) };
}

/** What a finished cell must look like; answers what is wrong. */
async function check(cell: Cell, started: Awaited<ReturnType<typeof begin>>, actions: readonly Action[], results: readonly string[], toolsAtAnswer: number, awaitedInHook: boolean): Promise<string[]> {
  const wrong: string[] = [], { threadId, streamId } = started.ids(), shut = actions.includes("shutdown");
  await settled(cell.idle());
  const stored = cell.controller && streamId ? await cell.stored(threadId, streamId) : null, ended = stored ? ENDED.test(stored) || stored === "none" : !started.outcomes.includes("suspended");
  if (results.includes("HANG")) wrong.push("hangs");
  const [first] = actions, accepted = results[0] === "ok";
  if (first === "abort" && !shut) {
    if (accepted && stored && !ended) wrong.push("accepted, but stored " + stored);
    if (accepted && cell.tools > toolsAtAnswer) wrong.push("a tool started after the answer");
    if (!accepted && !["AlreadyTerminal", "StreamNotFound"].includes(results[0]!)) wrong.push("rejects with " + results[0]);
    if (!accepted && stored && !ended) wrong.push("refused, but stored " + stored);
  }
  // Aborted before a continuation is admitted, the handle ends only that call.
  if ((first === "handle" || first === "signal") && actions.length === 1 && stored && !ended && !started.outcomes.includes("Cancelled")) wrong.push("lost, stored " + stored);
  if (stored?.startsWith("cancelled") && first !== "shutdown" && !started.outcomes.includes("Cancelled") && !stored.endsWith(":first")) wrong.push("records " + stored);
  const left = cell.left(!!stored && ended);
  if (left) wrong.push("leaves " + left);
  if (stored && stored !== "none") {
    const lease = await settled(cell.backend.ownership.acquire({ threadId, ownerToken: "probe", ttlMs: 1000 }).then((held) => cell.backend.ownership.release(held)));
    if (lease !== "ok" && !awaitedInHook) wrong.push("keeps the lease: " + lease);
  }
  if (await settled(cell.controller?.dispose() ?? cell.agent.shutdown()) !== "ok") wrong.push("does not dispose");
  if (cell.controller && !cell.disposed) wrong.push("never disposes its plugins");
  return wrong;
}

const SINGLE: Action[][] = [["abort"], ["handle"], ["signal"], ["shutdown"]];
const PAIRS: Action[][] = [["abort", "abort"], ["abort", "handle"], ["handle", "abort"], ["abort", "signal"], ["signal", "abort"], ["abort", "shutdown"]];
const NAMES = ["first", "second"] as const;
/** A Session has no handle, and what its call's signal does to a waiting execution is not decided. */
const allowed = (mode: Mode, actions: readonly Action[]) => mode !== "session" || actions.every((action) => action === "abort" || action === "shutdown");
const phases = (mode: Mode): Phase[] => mode === "standalone" ? ["start", "resume"] : ["start", "resume", "recover"];

it.each(["controller", "standalone", "session"] as const)("ends an execution at every gate (%s)", async (mode) => {
  const wrong: string[] = [];
  let cells = 0;
  for (const phase of phases(mode))
    for (const actions of [...SINGLE, ...PAIRS].filter((candidate) => allowed(mode, candidate)))
      for (let at = 0; ; at++) {
        const cell = new Cell(mode, phase), started = await begin(cell);
        cell.arm(at);
        const running = started.run();
        running.catch(() => { });
        if (!await cell.reached(running)) {
          await (cell.controller?.dispose() ?? cell.agent.shutdown());
          break;
        }
        // The Session has no execution to end before its input is queued.
        if (mode === "session" && phase === "start" && !started.session!.queue.count() && started.session!.isIdle()) {
          cell.release();
          await running;
          await cell.controller!.dispose();
          continue;
        }
        let tools = 0;
        const results = actions.map((action, index) => settled(started.act(action, NAMES[index]!).finally(() => { if (!index) tools = cell.tools; })));
        for (let turn = 0; turn < 3; turn++) await null;
        cell.release();
        const answers = await Promise.all(results);
        if (await settled(running) === "HANG") answers.push("HANG");
        for (const problem of await check(cell, started, actions, answers, tools, false)) wrong.push(`${phase} ${actions.join("+")} at gate ${at}: ${problem} (${answers})`);
        cells++;
      }
  expect(wrong).toEqual([]);
  expect(cells).toBeGreaterThan(50);
});

it.each(["controller", "session"] as const)("ends an execution from every awaited hook (%s)", async (mode) => {
  const wrong: string[] = [];
  Cell.hooked = true;
  try {
    for (const phase of phases(mode))
      for (let at = 0; ; at++) {
        const cell = new Cell(mode, phase), started = await begin(cell);
        let answer: string | undefined;
        cell.arm(at);
        cell.inHook = async () => { await (answer = undefined, settled(started.act("abort", "first")).then((result) => { answer = result; })); };
        const running = settled(started.run()), run = await running;
        await settled(cell.idle());
        cell.inHook = undefined;
        if (answer === undefined) {
          await cell.controller!.dispose();
          break;
        }
        for (const problem of await check(cell, started, ["abort"], [run === "HANG" ? run : answer], cell.tools, true)) wrong.push(`${phase} in hook ${at}: ${problem} (${answer})`);
      }
  } finally {
    Cell.hooked = false;
  }
  expect(wrong).toEqual([]);
});

it.each(["controller", "session"] as const)("answers what is stored when storage fails while an execution is cancelled (%s)", async (mode) => {
  const wrong: string[] = [];
  let cells = 0;
  for (const running of [false, true])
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
  expect(cells).toBeGreaterThan(50);
});
