import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, DEFAULT_CANCEL_REASON } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { append, defineNodeInterruption, END, Graph, last, reduce, BeavoryGraphError } from "../src/index.js";
import { MemoryGraphStore } from "../src/memory-store.js";
import { stored } from "./stored.js";

const approval = defineNodeInterruption({
  id: "approve",
  version: 1,
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});
/** A third of the run lease. */
const RENEW_MS = 100_000;
const code = (value: string) => expect.objectContaining({ code: value });
const collect = async <T>(events: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const event of events) out.push(event);
  return out;
};
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};
const linear = () => new Graph({ id: "linear", state: { log: append(z.string()), note: last(z.string().optional()) } })
  .node("a", () => ({ log: "a" })).node("b", () => ({ log: "b" })).edge("a", "b").edge("b", END).start("a");
const approvalGraph = () => new Graph({ id: "approval", state: { approved: last(z.boolean().optional()), log: append(z.string()) } })
  .node("ask", (_s, ctx) => ctx.suspend(approval))
  .node("done", (s) => ({ log: s.approved ? "yes" : "no" }))
  .edge("ask", "done").edge("done", END).interruption(approval).start("ask");
const yes = { interrupt: { id: "0:ask", definitionId: "approve" as const }, value: { ok: true } };
/** Starts a stored run of `graph` and returns its id. */
const startStored = async (store: MemoryGraphStore, graph: ReturnType<typeof approvalGraph>, scope?: { userId: string }) =>
  (await stored(graph, store).run({}, { ...(scope ? { scope } : {}) })).runId;
/** A node that waits for the run's signal, then rejects with its reason. */
const waitForAbort = (started?: () => void) => (_s: unknown, ctx: { signal: AbortSignal }) => new Promise<never>((_resolve, reject) => {
  started?.();
  if (ctx.signal.aborted) reject(ctx.signal.reason);
  ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
});

afterEach(() => { vi.useRealTimers(); });

describe("run and stream parity", () => {
  // Both calls use the same time and runId, so their outcomes can be compared whole.
  const same = () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-21T00:00:00.000Z"));
    return { runId: "r1" };
  };
  const fresh = <G extends object>(graph: G) => stored(graph, new MemoryGraphStore());
  const lastOutcome = async (events: AsyncIterable<{ type: string; outcome?: unknown }>) => {
    const all = await collect(events);
    expect(all[0]!.type).toBe("graph.started");
    expect(all.filter((event) => event.type === "graph.suspended" || event.type === "graph.end")).toHaveLength(1);
    return all.at(-1)!.outcome;
  };

  it("completed", async () => {
    const outcome = await fresh(linear()).run({}, same());
    expect(outcome).toEqual(await lastOutcome(fresh(linear()).stream({}, same())));
    expect(outcome).toMatchObject({ graphId: "linear", runId: "r1", status: "completed", reason: null, state: { log: ["a", "b"] }, interrupts: [], checkpoint: null, error: null, endedAt: expect.any(String) });
    expect(outcome).not.toHaveProperty("steps");
  });

  it("suspended", async () => {
    const outcome = await fresh(approvalGraph()).run({}, same());
    expect(outcome).toEqual(await lastOutcome(fresh(approvalGraph()).stream({}, same())));
    expect(outcome).toMatchObject({ status: "suspended", reason: null, interrupts: [{ id: "0:ask" }], checkpoint: { graphId: "approval" }, error: null, endedAt: null });
  });

  it("failed: a node that throws resolves with GraphNodeFailed, its code as the reason, as an Agent's", async () => {
    const graph = () => new Graph({ id: "boom", state: { v: last(z.number().optional()) } })
      .node("a", () => ({ v: 1 })).node("b", () => { throw new Error("boom"); }).edge("a", "b").edge("b", END).start("a");
    const outcome = await fresh(graph()).run({}, same());
    expect(outcome).toEqual(await lastOutcome(fresh(graph()).stream({}, same())));
    expect(outcome).toMatchObject({ status: "failed", reason: "GraphNodeFailed", state: { v: 1 }, checkpoint: null, error: { code: "GraphNodeFailed", details: { node: "b", step: 1, cause: { message: "boom" } } } });
    expect(outcome.error!.details).not.toHaveProperty("steps");
    expect(outcome.error!.details).not.toHaveProperty("state");
  });

  it("cancelled", async () => {
    // The node aborts its run's signal once it has started.
    const graph = (controller: AbortController) => new Graph({ id: "slow", state: { v: last(z.number().optional()) } })
      .node("a", waitForAbort(() => controller.abort(new Error("stop")))).edge("a", END).start("a");
    const [one, two] = [new AbortController(), new AbortController()];
    const outcome = await fresh(graph(one)).run({}, { ...same(), signal: one.signal });
    expect(outcome).toEqual(await lastOutcome(fresh(graph(two)).stream({}, { ...same(), signal: two.signal })));
    // An Error reason is recorded as the Agent records it: core's default reason, and no error.
    expect(outcome).toMatchObject({ status: "cancelled", reason: DEFAULT_CANCEL_REASON, error: null, endedAt: expect.any(String) });
  });

  it.each([true, false])("cancelled: a reason that cannot be stored records core's default reason (store: %s)", async (kept) => {
    const controller = new AbortController();
    const graph = new Graph({ id: "aborts", state: {} })
      .node("a", waitForAbort(() => controller.abort("a\u0000b"))).edge("a", END).start("a");
    expect(await (kept ? fresh(graph) : graph).run({}, { signal: controller.signal })).toMatchObject({ status: "cancelled", reason: DEFAULT_CANCEL_REASON, error: null });
  });

  it("cancelled: a plain abort() records core's default reason too", async () => {
    const controller = new AbortController();
    const graph = new Graph({ id: "slow", state: { v: last(z.number().optional()) } })
      .node("a", waitForAbort(() => controller.abort())).edge("a", END).start("a");
    const outcome = await graph.run({}, { signal: controller.signal });
    expect(outcome).toMatchObject({ status: "cancelled", reason: DEFAULT_CANCEL_REASON, error: null });
  });

  it.each([["no reason", undefined], ["an Error reason", new Error("stop")], ["a string reason", "stop"]])(
    "cancelled with %s records the reason an Agent records, with no error",
    async (_name, reason) => {
      const gate = Promise.withResolvers<void>();
      const model = new MockModel([{ text: "late", gate: gate.promise }]);
      const agent = new Agent({ id: crypto.randomUUID(), model });
      try {
        const agentSignal = new AbortController();
        const answering = agent.generate("hi", { signal: agentSignal.signal });
        await vi.waitFor(() => expect(model.calls).toHaveLength(1));
        agentSignal.abort(reason);
        const graphSignal = new AbortController();
        const graph = new Graph({ id: "slow", state: { v: last(z.number().optional()) } })
          .node("a", waitForAbort(() => graphSignal.abort(reason))).edge("a", END).start("a");
        const [agentOutcome, graphOutcome] = await Promise.all([answering, graph.run({}, { signal: graphSignal.signal })]);
        expect(agentOutcome).toMatchObject({ status: "cancelled", error: null });
        expect(graphOutcome).toMatchObject({ status: agentOutcome.status, reason: agentOutcome.reason, error: agentOutcome.error });
      } finally { await agent.shutdown(); }
    },
  );

  it("without a store the runId is generated", async () => {
    const [one, two] = [await linear().run({}), await linear().run({})];
    expect(one.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(one.runId).not.toBe(two.runId);
  });
});

describe("resume", () => {
  it("from a checkpoint", async () => {
    const graph = approvalGraph();
    const first = await graph.run({});
    if (first.status !== "suspended" || !first.checkpoint) throw new Error("expected a suspended run");
    const done = await graph.run({ resume: { checkpoint: first.checkpoint, answers: [yes] } });
    expect(done).toMatchObject({ status: "completed", state: { approved: true, log: ["yes"] } });
  });

  it("a stored run by runId keeps its runId and start time", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    const runId = await startStored(store, graph);
    const suspended = (await store.get("approval", runId))!;
    expect(suspended).toMatchObject({ status: "suspended", interrupts: [{ id: "0:ask" }] });
    const events = await collect(stored(graph, store).stream({ resume: { runId, answers: [yes] } }));
    expect(events[0]).toEqual({ type: "graph.started", graphId: "approval", runId, startedAt: suspended.createdAt });
    expect(events.at(-1)).toMatchObject({ type: "graph.end", outcome: { runId, status: "completed", startedAt: suspended.createdAt } });
    const done = (await store.get("approval", runId))!;
    expect(done).toMatchObject({ status: "completed", state: { approved: true, log: ["yes"] } });
    expect(done.version).toBeGreaterThan(suspended.version);
  });

  it("a bad answer rejects and keeps the run suspended", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    const runId = await startStored(store, graph);
    const before = await store.get("approval", runId);
    await expect(stored(graph, store).run({ resume: { runId, answers: [{ ...yes, value: { ok: "yes" } as never }] } }))
      .rejects.toMatchObject({ code: "InvalidData", details: { target: "response" } });
    expect(await store.get("approval", runId)).toEqual(before);
    expect(await stored(graph, store).run({ resume: { runId, answers: [{ ...yes, value: { ok: false } }] } })).toMatchObject({ state: { log: ["no"] } });
  });

  it("two concurrent resumes of one run: one conflicts", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    const runId = await startStored(store, graph);
    const results = await Promise.allSettled([
      stored(graph, store).run({ resume: { runId, answers: [yes] } }),
      stored(graph, store).run({ resume: { runId, answers: [yes] } }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: code("GraphRunConflict") });
  });

  it("a run that is not suspended conflicts, and one in another scope is not found", async () => {
    const store = new MemoryGraphStore();
    const { runId } = await stored(linear(), store).run({});
    await expect(stored(linear(), store).run({ resume: { runId, answers: [] } })).rejects.toEqual(code("GraphRunConflict"));
    const scoped = await startStored(store, approvalGraph(), { userId: "u1" });
    await expect(stored(approvalGraph(), store).run({ resume: { runId: scoped, answers: [yes] } }, { scope: { userId: "u2" } })).rejects.toEqual(code("GraphRunNotFound"));
  });

  it("an already-aborted resume rejects with Cancelled, resolves nothing and leaves the run suspended", async () => {
    const resolve = vi.fn(approval.resolve);
    const interruption = defineNodeInterruption({ ...approval, resolve });
    const graph = new Graph({ id: "approval", state: { approved: last(z.boolean().optional()) } })
      .node("ask", (_s, ctx) => ctx.suspend(interruption)).edge("ask", END).interruption(interruption).start("ask");
    const store = new MemoryGraphStore();
    const { runId } = await stored(graph, store).run({});
    const before = await store.get(graph.id, runId);
    const signal = AbortSignal.abort(new Error("stop"));
    await expect(stored(graph, store).run({ resume: { runId, answers: [yes] } }, { signal })).rejects.toEqual(code("Cancelled"));
    expect(() => stored(graph, store).stream({ resume: { runId, answers: [yes] } }, { signal })).toThrow(code("Cancelled"));
    expect(resolve).not.toHaveBeenCalled();
    expect(await store.get(graph.id, runId)).toEqual(before);
  });

  it("an already-aborted checkpoint resume rejects with Cancelled", async () => {
    const graph = approvalGraph();
    const first = await graph.run({});
    if (first.status !== "suspended" || !first.checkpoint) throw new Error("expected a suspended run");
    await expect(graph.run({ resume: { checkpoint: first.checkpoint, answers: [yes] } }, { signal: AbortSignal.abort() })).rejects.toEqual(code("Cancelled"));
  });

  it("answers are parsed once per resume", async () => {
    let parses = 0;
    const counted = defineNodeInterruption({ ...approval, responseSchema: approval.responseSchema.transform((value) => { parses++; return value; }) });
    const graph = new Graph({ id: "counted", state: { approved: last(z.boolean().optional()) } })
      .node("ask", (_s, ctx) => ctx.suspend(counted)).edge("ask", END).interruption(counted).start("ask");
    const store = new MemoryGraphStore();
    const { runId } = await stored(graph, store).run({});
    await stored(graph, store).run({ resume: { runId, answers: [yes] } });
    expect(parses).toBe(1);
  });

  it("a resume whose pending step is at maxSteps ends stopped, as an Agent resume past its maxTurns", async () => {
    const resolve = vi.fn(approval.resolve);
    const interruption = defineNodeInterruption({ ...approval, resolve });
    const twoSteps = () => new Graph({ id: "approval", state: { approved: last(z.boolean().optional()) } })
      .node("first", () => ({})).node("ask", (_s, ctx) => ctx.suspend(interruption))
      .edge("first", "ask").edge("ask", END).interruption(interruption).start("first");
    const store = new MemoryGraphStore(), graph = twoSteps();
    const { runId } = await stored(graph, store).run({});
    const suspended = await store.get(graph.id, runId);
    const answers = [{ interrupt: { id: "1:ask", definitionId: "approve" as const }, value: { ok: true } }];
    await expect(stored(graph, store).run({ resume: { runId, answers } }, { maxSteps: 0 })).rejects.toEqual(code("GraphInvalid"));
    expect(await store.get(graph.id, runId)).toEqual(suspended);
    const stopped = { status: "stopped", reason: "GraphStepLimit", error: null, state: suspended!.state, interrupts: [], checkpoint: null };
    expect(await twoSteps().run({ resume: { checkpoint: suspended!.checkpoint!, answers } }, { maxSteps: 1 })).toMatchObject(stopped);
    expect(await stored(graph, store).run({ resume: { runId, answers } }, { maxSteps: 1 })).toMatchObject(stopped);
    // The pending node's answer is never resolved: the step does not run.
    expect(resolve).not.toHaveBeenCalled();
    expect(await store.get(graph.id, runId)).toMatchObject({ status: "stopped", reason: "GraphStepLimit", error: null, interrupts: [], checkpoint: null });
  });
});

describe("call options", () => {
  it("runId or scope without a store is InvalidConfiguration", () => {
    expect(() => linear().stream({}, { runId: "r1" })).toThrow(code("InvalidConfiguration"));
    expect(() => linear().stream({}, { scope: { userId: "u1" } })).toThrow(code("InvalidConfiguration"));
  });

  it("a resume by runId needs a store; a checkpoint resume takes none, nor a runId option", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    const first = await graph.run({});
    if (first.status !== "suspended" || !first.checkpoint) throw new Error("expected a suspended run");
    const { checkpoint } = first;
    expect(() => graph.stream({ resume: { runId: "r1", answers: [yes] } })).toThrow(code("InvalidConfiguration"));
    expect(() => stored(graph, store).stream({ resume: { checkpoint, answers: [yes] } })).toThrow(code("InvalidConfiguration"));
    expect(() => stored(graph, store).stream({ resume: { runId: "r1", answers: [yes] } }, { runId: "r2" })).toThrow(code("InvalidConfiguration"));
    expect(() => graph.stream({ resume: { answers: [yes] } } as never)).toThrow(code("InvalidConfiguration"));
  });

  it("no state field can be named resume", () => {
    expect(() => new Graph({ id: "g", state: { resume: last(z.string()) } })).toThrow(code("GraphInvalid"));
  });

  it.each(["as its write starts", "after its write"] as const)("a signal aborted while the suspension is stored (%s) does nothing: the run can be answered, as an Agent's", async (when) => {
    for (const method of ["run", "stream"] as const) {
      const store = new MemoryGraphStore(), finish = store.finish.bind(store), control = new AbortController();
      store.finish = async (graphId, runId, version, outcome) => {
        if (outcome.status === "suspended" && when === "as its write starts") control.abort("late");
        const run = await finish(graphId, runId, version, outcome);
        if (outcome.status === "suspended") control.abort("late");
        return run;
      };
      const options = { signal: control.signal, runId: "r1" }, graph = stored(approvalGraph(), store);
      const outcome = method === "run" ? await graph.run({}, options) : ((await collect(graph.stream({}, options))).at(-1) as { outcome: object }).outcome;
      expect(control.signal.aborted).toBe(true);
      expect(outcome).toMatchObject({ status: "suspended", interrupts: [expect.any(Object)] });
      expect(await store.get("approval", "r1")).toMatchObject({ status: "suspended", checkpoint: expect.any(Object), leaseExpiresAt: null });
      expect(await stored(approvalGraph(), store).run({ resume: { runId: "r1", answers: [yes] } })).toMatchObject({ status: "completed" });
    }
  });

  it("a signal aborted before the suspension's write starts cancels the run, also while a renewal is still being written", async () => {
    vi.useFakeTimers();
    try {
      const store = new MemoryGraphStore(), renew = store.renew.bind(store), control = new AbortController();
      const renewing = Promise.withResolvers<void>(), renewed = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>();
      store.renew = async (...args) => { renewing.resolve(); await renewed.promise; return renew(...args); };
      const graph = new Graph({ id: "asks", state: { approved: last(z.boolean().optional()) } }).node("a", async (_state, ctx) => { await asked.promise; return ctx.suspend(approval); }).edge("a", END).interruption(approval).start("a");
      const running = stored(graph, store).run({}, { signal: control.signal, runId: "r1" });
      await vi.advanceTimersByTimeAsync(RENEW_MS);
      await renewing.promise;
      asked.resolve();
      await vi.advanceTimersByTimeAsync(1);
      control.abort("stop");
      renewed.resolve();
      expect(await running).toMatchObject({ status: "cancelled", reason: "stop", interrupts: [], checkpoint: null, error: null });
      expect(await store.get("asks", "r1")).toMatchObject({ status: "cancelled", reason: "stop", interrupts: [], leaseExpiresAt: null });
    } finally { vi.useRealTimers(); }
  });

  it("a cancel the store fails once is stored on the second try, not as a failure", async () => {
    const store = new MemoryGraphStore(), finish = store.finish.bind(store), control = new AbortController();
    let refused = false;
    store.finish = async (graphId, runId, version, outcome) => {
      if (outcome.status === "cancelled" && !refused) { refused = true; throw new Error("database down"); }
      return finish(graphId, runId, version, outcome);
    };
    const graph = new Graph({ id: "waits", state: { v: last(z.number().optional()) } }).node("a", waitForAbort(() => control.abort("stop"))).edge("a", END).start("a");
    expect(await stored(graph, store).run({}, { signal: control.signal, runId: "r1" })).toMatchObject({ status: "cancelled", reason: "stop" });
    expect(await store.get("waits", "r1")).toMatchObject({ status: "cancelled", reason: "stop", error: null });
  });

  it("an already-aborted signal rejects with Cancelled before graph.started and creates no run", async () => {
    const store = new MemoryGraphStore();
    const node = vi.fn(() => ({}));
    const graph = new Graph({ id: "linear", state: {} }).node("a", node).edge("a", END).start("a");
    await expect(stored(graph, store).run({}, { signal: AbortSignal.abort() })).rejects.toEqual(code("Cancelled"));
    expect(() => graph.stream({}, { signal: AbortSignal.abort() })).toThrow(code("Cancelled"));
    // A signal that aborts after stream() returns but before iteration starts is still before the run.
    const controller = new AbortController();
    const events = stored(graph, store).stream({}, { signal: controller.signal });
    controller.abort();
    await expect(events.next()).rejects.toEqual(code("Cancelled"));
    expect((await store.list({ graphId: "linear" })).items).toEqual([]);
    expect(node).not.toHaveBeenCalled();
  });

  it("an invalid graph, maxSteps or input creates no run", async () => {
    const store = new MemoryGraphStore();
    await expect(stored(linear(), store).run({}, { maxSteps: 0 })).rejects.toEqual(code("GraphInvalid"));
    const unstarted = new Graph({ id: "linear", state: { v: last(z.number().optional()) } }).node("a", () => ({})).edge("a", END);
    await expect(stored(unstarted, store).run({})).rejects.toEqual(code("GraphInvalid"));
    await expect(stored(linear(), store).run({ ghost: 1 } as never)).rejects.toMatchObject({ code: "InvalidData", details: { target: "input" } });
    expect((await store.list({ graphId: "linear" })).items).toEqual([]);
  });
});

describe("a stored run", () => {
  it("starts with graph.started carrying graphId, runId and the stored start time", async () => {
    const store = new MemoryGraphStore();
    const events = await collect(stored(linear(), store).stream({}, { runId: "r1" }));
    expect(events[0]).toEqual({ type: "graph.started", graphId: "linear", runId: "r1", startedAt: (await store.get("linear", "r1"))!.createdAt });
    expect(events.at(-1)!.type).toBe("graph.end");
  });

  it("stores its steps, scope and completed outcome", async () => {
    const store = new MemoryGraphStore();
    const { runId } = await stored(linear(), store).run({}, { scope: { userId: "u1" } });
    expect(await store.get("linear", runId)).toMatchObject({ status: "completed", state: { log: ["a", "b"] }, scope: { userId: "u1" }, input: {} });
    expect((await store.steps("linear", runId)).items.map((step) => [step.nodes, step.updates])).toEqual([[["a"], { a: { log: "a" } }], [["b"], { b: { log: "b" } }]]);
  });

  it("stores the input as the schema output", async () => {
    const store = new MemoryGraphStore();
    const graph = new Graph({ id: "lengths", state: { len: last(z.string().transform((text) => text.length)), tags: append(z.string()) } })
      .node("a", () => ({})).edge("a", END).start("a");
    const { runId } = await stored(graph, store).run({ len: "abc", tags: undefined });
    expect((await store.get("lengths", runId))!.input).toEqual({ len: 3 });
  });

  it("a failed run is stored failed with its cause and no step log", async () => {
    const store = new MemoryGraphStore();
    const graph = new Graph({ id: "db", state: { v: last(z.number().optional()) } })
      .node("a", () => ({ v: 1 })).node("b", () => { throw new Error("db down"); }).edge("a", "b").edge("b", END).start("a");
    const outcome = await stored(graph, store).run({});
    expect(outcome.error).toMatchObject({ code: "GraphNodeFailed", details: { node: "b", step: 1, cause: { message: "db down" } } });
    expect((await store.get("db", outcome.runId))!).toMatchObject({ status: "failed", error: outcome.error });
  });

  it("keeps the failure that cancelled its sibling", async () => {
    const store = new MemoryGraphStore();
    const graph = new Graph({ id: "g", state: {} })
      .node("waiting", (_s, ctx) => new Promise<never>((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => reject(new Error("cancelled by sibling")), { once: true });
      }))
      .node("failing", () => { throw new Error("original failure"); })
      .edge("waiting", END).edge("failing", END).start(["waiting", "failing"]);
    const outcome = await stored(graph, store).run({});
    expect((await store.get(graph.id, outcome.runId))!.error).toMatchObject({ code: "GraphNodeFailed", details: { node: "failing", cause: { message: "original failure" } } });
  });

  it("a non-JSON update fails with InvalidData", async () => {
    const store = new MemoryGraphStore();
    const graph = new Graph({ id: "dates", state: { at: last(z.unknown().optional()) } })
      .node("a", () => ({ at: new Date() })).edge("a", END).start("a");
    const outcome = await stored(graph, store).run({});
    expect(outcome).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "update", node: "a" } } });
    expect((await store.get("dates", outcome.runId))!.status).toBe("failed");
  });

  it("an outcome the store cannot save is stored and reported as failed instead of left running", async () => {
    // For example a final state or checkpoint larger than the database accepts.
    class LimitedStore extends MemoryGraphStore {
      override async finish(...args: Parameters<MemoryGraphStore["finish"]>): ReturnType<MemoryGraphStore["finish"]> {
        if (args[3].status !== "failed") throw new Error("document too large");
        return super.finish(...args);
      }
    }
    const store = new LimitedStore();
    const events = await collect(stored(linear(), store).stream({}));
    expect(events.at(-1)).toMatchObject({ type: "graph.end", outcome: { status: "failed", error: { message: "document too large" }, state: { log: ["a", "b"] } } });
    const [run] = (await store.list({ graphId: "linear" })).items;
    expect(run).toMatchObject({ status: "failed", error: { message: "document too large" } });
    // The reason is the error's code, on the outcome and the stored run, as an Agent's failed outcome has it.
    const { outcome } = events.at(-1) as Extract<(typeof events)[number], { type: "graph.end" }>;
    expect(outcome.reason).toBe(outcome.error!.code);
    expect(run!.reason).toBe(run!.error!.code);
  });

  it("a store that cannot save any outcome rejects with its error", async () => {
    class DownStore extends MemoryGraphStore {
      override async finish(): ReturnType<MemoryGraphStore["finish"]> { throw new Error("connection lost"); }
    }
    await expect(stored(linear(), new DownStore()).run({})).rejects.toThrow("connection lost");
  });

  it("a step the store cannot save rejects, and the run is stored failed", async () => {
    class NoSteps extends MemoryGraphStore {
      override async step(): ReturnType<MemoryGraphStore["step"]> { throw new Error("step refused"); }
    }
    const store = new NoSteps();
    await expect(stored(linear(), store).run({}, { runId: "r1" })).rejects.toThrow("step refused");
    expect(await store.get("linear", "r1")).toMatchObject({ status: "failed", error: { message: "step refused" } });
  });
});

describe("Review Focus 1: a stored suspended run resumed after the graph changed", () => {
  const state = { approved: last(z.boolean().optional()), log: append(z.string()) };
  const variants = {
    "the interruption was removed": () => new Graph({ id: "approval", state })
      .node("ask", () => ({})).node("done", () => ({})).edge("ask", "done").edge("done", END).start("ask"),
    "a pending node was renamed": () => new Graph({ id: "approval", state })
      .node("asking", (_s, ctx) => ctx.suspend(approval)).node("done", () => ({}))
      .edge("asking", "done").edge("done", END).interruption(approval).start("asking"),
  };

  it.each(Object.keys(variants) as (keyof typeof variants)[])("%s: ResumeIncompatible and the run is unchanged", async (variant) => {
    const store = new MemoryGraphStore();
    const runId = await startStored(store, approvalGraph());
    const before = await store.get("approval", runId);
    // Each variant is another Graph type, and a union of generic run signatures is not callable.
    const graph: { run(input: { resume: { runId: string; answers: never } }): Promise<unknown> } = variants[variant]();
    await expect(stored(graph, store).run({ resume: { runId, answers: [yes] as never } }))
      .rejects.toEqual(code("ResumeIncompatible"));
    expect(await store.get("approval", runId)).toEqual(before);
  });

  it("an older checkpoint version: ResumeIncompatible and the run is unchanged", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    const first = await graph.run({});
    if (first.status !== "suspended" || !first.checkpoint) throw new Error("expected a suspended run");
    const created = await store.create({ graphId: "approval", input: {} });
    const old = await store.finish("approval", created.runId, created.version, {
      status: "suspended", state: first.checkpoint.state, interrupts: [...first.interrupts], checkpoint: { ...first.checkpoint, version: 1 as 2 },
    });
    await expect(stored(graph, store).run({ resume: { runId: old.runId, answers: [yes] } })).rejects.toEqual(code("ResumeIncompatible"));
    expect(await store.get("approval", old.runId)).toEqual(old);
  });
});

describe("Review Focus 2: a consumer that stops reading early", () => {
  it("only stops reading, as with an Agent stream: the run goes on and the store keeps its outcome", async () => {
    const next = vi.fn(() => ({ log: "b" }));
    const graph = new Graph({ id: "linear", state: { log: append(z.string()) } })
      .node("a", () => ({ log: "a" })).node("b", next).edge("a", "b").edge("b", END).start("a");
    const store = new MemoryGraphStore();
    for await (const event of stored(graph, store).stream({}, { runId: "r1" })) if (event.type === "step.end") break;
    await vi.waitFor(async () => expect(await store.get("linear", "r1")).toMatchObject({ status: "completed", state: { log: ["a", "b"] }, reason: null }));
    expect(next).toHaveBeenCalledOnce();
  });

  it("right after graph.started, for a run and a resume", async () => {
    const store = new MemoryGraphStore();
    for await (const event of stored(linear(), store).stream({}, { runId: "r1" })) if (event.type === "graph.started") break;
    await vi.waitFor(async () => expect((await store.get("linear", "r1"))!.status).toBe("completed"));
    const graph = approvalGraph();
    const runId = await startStored(store, graph);
    for await (const event of stored(graph, store).stream({ resume: { runId, answers: [yes] } })) if (event.type === "graph.started") break;
    await vi.waitFor(async () => expect(await store.get("approval", runId)).toMatchObject({ status: "completed", state: { log: ["yes"] } }));
  });

  it("a store failure nobody reads any more is reported, as the server reports one; a fenced writer's conflict is not", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => { });
    try {
      // The fenced run goes first, so a report of its conflict would come before the other run's.
      for (const failure of [new BeavoryGraphError("GraphRunConflict", "fenced"), new Error("database down")]) {
        const store = new MemoryGraphStore();
        store.step = async () => { throw failure; };
        store.finish = async () => { throw failure; };
        for await (const event of stored(linear(), store).stream({})) if (event.type === "graph.started") break;
      }
      await vi.waitFor(() => expect(report).toHaveBeenCalled());
      expect(report.mock.calls).toEqual([[expect.objectContaining({ message: "database down" })]]);
    } finally { report.mockRestore(); }
  });

  it("a run left before it starts never starts", async () => {
    const store = new MemoryGraphStore();
    await stored(linear(), store).stream({}, { runId: "r1" }).return();
    expect(await store.get("linear", "r1")).toBeNull();
  });
});

describe("two answers for one interrupt", () => {
  it("reject InvalidConfiguration and leave the stored run unchanged", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    const runId = await startStored(store, graph);
    const before = await store.get("approval", runId);
    await expect(stored(graph, store).run({ resume: { runId, answers: [yes, yes] } })).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining("Duplicate answer") });
    expect(await store.get("approval", runId)).toEqual(before);
  });
});

describe("Review Focus 3: two nodes suspend and a third updates in one step", () => {
  const vote = defineNodeInterruption({ id: "vote", version: 1, responseSchema: z.boolean(), resolve: (ok) => ({ votes: ok }) });
  const graph = () => new Graph({ id: "votes", state: { votes: append(z.boolean()), count: reduce(z.number(), (a, b) => a + b, 0) } })
    .node("a", (_s, ctx) => ctx.suspend(vote))
    .node("b", (_s, ctx) => ctx.suspend(vote))
    .node("counter", () => ({ count: 1 }))
    .edge("a", END).edge("b", END).edge("counter", END).interruption(vote).start(["a", "b", "counter"]);
  const answer = (id: string) => ({ interrupt: { id, definitionId: "vote" as const }, value: true });

  it("a resume with one answer claims nothing; with both, the third node's update merges once", async () => {
    const store = new MemoryGraphStore();
    const { runId } = await stored(graph(), store).run({});
    const suspended = (await store.get("votes", runId))!;
    expect(suspended.interrupts.map((interrupt) => interrupt.id)).toEqual(["0:a", "0:b"]);
    await expect(stored(graph(), store).run({ resume: { runId, answers: [answer("0:a")] } })).rejects.toEqual(code("InvalidConfiguration"));
    expect(await store.get("votes", runId)).toMatchObject({ status: "suspended", version: suspended.version });
    const done = await stored(graph(), store).run({ resume: { runId, answers: [answer("0:a"), answer("0:b")] } });
    expect(done).toMatchObject({ status: "completed", state: { votes: [true, true], count: 1 } });
    expect((await store.steps("votes", runId)).items).toMatchObject([{ index: 0, updates: { a: { votes: true }, b: { votes: true }, counter: { count: 1 } } }]);
  });
});

describe("a step where one node suspends", () => {
  const ask = defineNodeInterruption({ id: "ask", version: 1, responseSchema: z.boolean(), resolve: (ok) => ({ ok }) });
  const suspending = (sibling: () => object) => new Graph({ id: "s", state: { ok: last(z.boolean().optional()), n: last(z.number().optional()) } })
    .node("a", (_s, ctx) => ctx.suspend(ask)).node("b", sibling).node("c", () => ({}))
    .edge("a", END).edge("b", END).edge("c", END).interruption(ask).start(["a", "b", "c"]);

  it("fails at once, before anything is stored as suspended, when a sibling's update is invalid", async () => {
    const store = new MemoryGraphStore();
    const outcome = await stored(suspending(() => ({ n: "not a number" })), store).run({}, { runId: "r1" });
    expect(outcome).toMatchObject({ status: "failed", interrupts: [], checkpoint: null, error: { code: "InvalidData", details: { target: "update", node: "b", step: 0 } } });
    expect(await store.get("s", "r1")).toMatchObject({ status: "failed", interrupts: [], error: { code: "InvalidData" } });
  });

  it("fails when two finished siblings write one last field", async () => {
    const graph = new Graph({ id: "s", state: { ok: last(z.boolean().optional()), n: last(z.number().optional()) } })
      .node("a", (_s, ctx) => ctx.suspend(ask)).node("b", () => ({ n: 1 })).node("c", () => ({ n: 2 }))
      .edge("a", END).edge("b", END).edge("c", END).interruption(ask).start(["a", "b", "c"]);
    expect(await graph.run({})).toMatchObject({ status: "failed", error: { code: "GraphStateConflict", details: { field: "n", step: 0 } } });
  });
});

describe("Review Focus 5: the signal aborts during a step", () => {
  const setup = () => {
    const started = deferred();
    const next = vi.fn(() => ({}));
    const graph = new Graph({ id: "slow", state: { v: last(z.number().optional()) } })
      .node("a", waitForAbort(started.resolve)).node("b", next).edge("a", "b").edge("b", END).start("a");
    return { graph, started, next, store: new MemoryGraphStore(), controller: new AbortController() };
  };

  it("run resolves cancelled, the store holds cancelled and the next step never starts", async () => {
    const { graph, started, next, store, controller } = setup();
    const running = stored(graph, store).run({}, { runId: "r1", signal: controller.signal });
    await started.promise;
    controller.abort(new Error("stop"));
    expect(await running).toMatchObject({ status: "cancelled", reason: DEFAULT_CANCEL_REASON, error: null });
    expect(await store.get("slow", "r1")).toMatchObject({ status: "cancelled", reason: DEFAULT_CANCEL_REASON, error: null });
    expect(next).not.toHaveBeenCalled();
  });

  it("stream ends with graph.end whose outcome is cancelled", async () => {
    const { graph, started, next, store, controller } = setup();
    const events = collect(stored(graph, store).stream({}, { runId: "r1", signal: controller.signal }));
    await started.promise;
    controller.abort(new Error("stop"));
    expect((await events).at(-1)).toMatchObject({ type: "graph.end", outcome: { status: "cancelled", reason: DEFAULT_CANCEL_REASON, error: null } });
    expect((await store.get("slow", "r1"))!.status).toBe("cancelled");
    expect(next).not.toHaveBeenCalled();
  });

  it.each(["step.start", "step.end"] as const)("an abort at %s stops further graph work", async (boundary) => {
    const node = vi.fn(() => ({}));
    const route = vi.fn((): typeof END => END);
    const graph = new Graph({ id: "g", state: {} }).node("a", node).edge("a", route, [END]).start("a");
    const store = new MemoryGraphStore();
    const controller = new AbortController();
    const events = [];
    for await (const event of stored(graph, store).stream({}, { runId: "r1", signal: controller.signal })) {
      events.push(event);
      if (event.type === boundary) controller.abort(new Error("stop"));
    }
    expect(events.at(-1)).toMatchObject({ type: "graph.end", outcome: { status: "cancelled" } });
    expect(node).toHaveBeenCalledTimes(boundary === "step.start" ? 0 : 1);
    expect(route).not.toHaveBeenCalled();
    expect(await store.get(graph.id, "r1")).toMatchObject({ status: "cancelled" });
  });
});
