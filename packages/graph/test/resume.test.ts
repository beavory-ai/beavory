import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  append, defineNodeInterruption, END, Graph, last, MemoryGraphStore, Suspend, type GraphCheckpoint, type GraphInterrupt, type GraphStore,
} from "../src/index.js";
import { GRAPH_RUN_LEASE_MS } from "../src/run-state.js";

const approval = defineNodeInterruption({
  id: "refund:approve",
  version: 1,
  payloadSchema: z.object({ amount: z.number(), currency: z.string().default("USD") }),
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});
/** No payloadSchema: suspend takes no payload. */
const ask = defineNodeInterruption({
  id: "ask",
  version: 1,
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});
const code = (value: string) => expect.objectContaining({ code: value });
const yes = (id: string) => ({ interrupt: { id, definitionId: "refund:approve" as const }, value: { ok: true } });
const yesAsk = (id: string) => ({ interrupt: { id, definitionId: "ask" as const }, value: { ok: true } });

function refundGraph(counter = { approve: 0, audit: 0 }) {
  return new Graph({ id: "refund", state: { amount: last(z.number().optional()), approved: last(z.boolean().optional()), log: append(z.string()) } })
    .node("check", () => ({ log: "check" }))
    .node("approve", (s, ctx) => { counter.approve++; return ctx.suspend(approval, { amount: s.amount! }); })
    .node("audit", () => { counter.audit++; return { log: "audit" }; })
    .node("refund", () => ({ log: "refund" }))
    .edge("check", ["approve", "audit"])
    .edge(["approve", "audit"], "refund")
    .edge("refund", END)
    .interruption(approval)
    .start("check");
}
/** Narrows an outcome to a suspended one, whose checkpoint is set. */
const suspendedOf = ({ status, interrupts, checkpoint }: { status: string; interrupts: readonly GraphInterrupt[]; checkpoint: GraphCheckpoint | null }) => {
  if (status !== "suspended" || !checkpoint) throw new Error("expected a suspended run");
  return { status, interrupts, checkpoint };
};
const suspended = async (graph = refundGraph()) => suspendedOf(await graph.run({ amount: 500 }));
const failedWith = (error: Record<string, unknown>) => expect.objectContaining({ status: "failed", error: expect.objectContaining(error) });

describe("node suspend and resume", () => {
  it("suspend returns checkpoint and interrupts", async () => {
    const result = await suspended();
    expect(result.status).toBe("suspended");
    expect(result.interrupts).toEqual([
      { id: "1:approve", node: "approve", definitionId: "refund:approve", definitionVersion: 1, payload: { amount: 500, currency: "USD" }, responseJsonSchema: approval.responseJsonSchema },
    ]);
    expect(JSON.parse(JSON.stringify(result.checkpoint))).toEqual(result.checkpoint);
  });

  it("resume resolves the answer into state and does not rerun the node", async () => {
    const counter = { approve: 0, audit: 0 };
    const graph = refundGraph(counter);
    const first = await suspended(graph);
    const done = await graph.run({ resume: { checkpoint: first.checkpoint, answers: [yes("1:approve")] } });
    expect(done.status).toBe("completed");
    expect(done.state.approved).toBe(true);
    expect(counter.approve).toBe(1);
  });

  it("siblings of a suspended node finish and their updates survive resume", async () => {
    const counter = { approve: 0, audit: 0 };
    const graph = refundGraph(counter);
    const done = await graph.run({ resume: { checkpoint: (await suspended(graph)).checkpoint, answers: [{ interrupt: { id: "1:approve", definitionId: "refund:approve" }, value: { ok: false } }] } });
    expect(done.state.log).toEqual(["check", "audit", "refund"]);
    expect(counter.audit).toBe(1);
  });

  it("several nodes suspend in one step and a missing answer is InvalidConfiguration naming it", async () => {
    const vote = defineNodeInterruption({ ...ask, resolve: (answer) => ({ votes: answer.ok }) });
    const graph = new Graph({ id: "two", state: { votes: append(z.boolean()) } })
      .node("a", (_s, ctx) => ctx.suspend(vote))
      .node("b", (_s, ctx) => ctx.suspend(vote))
      .edge("a", END).edge("b", END).interruption(vote).start(["a", "b"]);
    const result = suspendedOf(await graph.run({}));
    expect(result.interrupts.map((interrupt) => interrupt.id)).toEqual(["0:a", "0:b"]);
    await expect(graph.run({ resume: { checkpoint: result.checkpoint, answers: [yesAsk("0:a")] } })).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining("0:b") });
    expect((await graph.run({ resume: { checkpoint: result.checkpoint, answers: [yesAsk("0:a"), yesAsk("0:b")] } })).status).toBe("completed");
  });

  it("an answer that fails its schema is InvalidData with target response and changes nothing", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    await expect(graph.run({ resume: { checkpoint, answers: [{ interrupt: { id: "1:approve", definitionId: "refund:approve" }, value: { ok: "yes" } as never }] } }))
      .rejects.toMatchObject({ code: "InvalidData", details: { target: "response", interruptId: "1:approve", issues: ["ok: expected boolean"] } });
    expect((await graph.run({ resume: { checkpoint, answers: [yes("1:approve")] } })).status).toBe("completed");
  });

  it("an answer for an unknown interrupt is InterruptNotFound", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    await expect(graph.run({ resume: { checkpoint, answers: [yes("1:approve"), yes("9:typo")] } })).rejects.toEqual(code("InterruptNotFound"));
  });

  it("answers must be an array of { interrupt, value }", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    await expect(graph.run({ resume: { checkpoint, answers: { "1:approve": { ok: true } } as never } })).rejects.toEqual(code("InvalidConfiguration"));
  });

  it("resolve throwing is GraphNodeFailed", async () => {
    const broken = defineNodeInterruption({ ...approval, resolve: () => { throw new Error("resolve"); } });
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", (_s, ctx) => ctx.suspend(broken, { amount: 1 })).edge("a", END).interruption(broken).start("a");
    const { checkpoint } = suspendedOf(await graph.run({}));
    expect(await graph.run({ resume: { checkpoint, answers: [yes("0:a")] } })).toEqual(failedWith({ code: "GraphNodeFailed", details: expect.objectContaining({ node: "a" }) }));
  });

  it("resume rejects foreign, stale or no longer registered checkpoints as ResumeIncompatible", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    const answers = [yes("1:approve")];
    const variants: GraphCheckpoint[] = [
      { ...checkpoint, graphId: "other" },
      { ...checkpoint, version: 1 as 2 },
      { ...checkpoint, pending: { ...checkpoint.pending, nodes: ["ghost"] } },
      { ...checkpoint, pending: { ...checkpoint.pending, suspended: [{ ...checkpoint.pending.suspended[0]!, definitionId: "refund:approve", definitionVersion: 9 }] } },
    ];
    for (const variant of variants)
      await expect(graph.run({ resume: { checkpoint: variant, answers } })).rejects.toEqual(code("ResumeIncompatible"));
  });

  it("maxSteps counts across resume", async () => {
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", () => ({})).node("b", () => ({}))
      .node("approve", (_s, ctx) => ctx.suspend(ask))
      .node("c", () => ({}))
      .edge("a", "b").edge("b", "approve").edge("approve", "c").edge("c", END)
      .interruption(ask).start("a");
    const { checkpoint } = suspendedOf(await graph.run({}));
    expect(checkpoint.step).toBe(2);
    expect(await graph.run({ resume: { checkpoint, answers: [yesAsk("2:approve")] } }, { maxSteps: 3 })).toMatchObject({ status: "stopped", reason: "GraphStepLimit", error: null });
  });

  it("the suspend payload is parsed by payloadSchema and resolve gets the parsed payload", async () => {
    let seen: unknown;
    const priced = defineNodeInterruption({ ...approval, resolve: (answer, payload) => { seen = payload; return { approved: answer.ok }; } });
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", (_s, ctx) => ctx.suspend(priced, { amount: 3 })).edge("a", END).interruption(priced).start("a");
    const { checkpoint, interrupts } = suspendedOf(await graph.run({}));
    expect(interrupts[0]!.payload).toEqual({ amount: 3, currency: "USD" });
    await graph.run({ resume: { checkpoint, answers: [yes("0:a")] } });
    expect(seen).toEqual({ amount: 3, currency: "USD" });
  });

  it("a payload that fails payloadSchema is InvalidData with target payload", async () => {
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", (_s, ctx) => ctx.suspend(approval, { amount: "3" } as never)).edge("a", END).interruption(approval).start("a");
    expect(await graph.run({})).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "payload", node: "a", issues: ["amount: expected number"] } } });
  });

  it("a Suspend built without ctx.suspend is held to the same payload rule", async () => {
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", () => new Suspend(approval, { amount: 3 })).edge("a", END).interruption(approval).start("a");
    const { interrupts, checkpoint } = suspendedOf(await graph.run({}));
    expect(interrupts[0]!.payload).toEqual({ amount: 3, currency: "USD" });
    expect(checkpoint.pending.suspended[0]!.payload).toEqual({ amount: 3, currency: "USD" });
    const bad = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", () => new Suspend(approval, { amount: "3" })).edge("a", END).interruption(approval).start("a");
    expect(await bad.run({})).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "payload", node: "a", issues: ["amount: expected number"] } } });
  });

  it("without payloadSchema the stored payload is null and a payload is InvalidData", async () => {
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", (_s, ctx) => ctx.suspend(ask)).edge("a", END).interruption(ask).start("a");
    const result = suspendedOf(await graph.run({}));
    expect(result.interrupts[0]!.payload).toBeNull();
    expect(result.checkpoint.pending.suspended[0]!.payload).toBeNull();
    const extra = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", (_s, ctx) => (ctx.suspend as (definition: typeof ask, payload: unknown) => never)(ask, { n: 1 })).edge("a", END).interruption(ask).start("a");
    expect(await extra.run({})).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "payload", node: "a" } } });
  });

  it("suspending with an unregistered interruption is GraphInvalid", async () => {
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", (_s, ctx) => ctx.suspend(ask)).edge("a", END).start("a");
    expect(await graph.run({})).toEqual(failedWith({ code: "GraphInvalid" }));
  });

  it("a resume stream emits node.end for resolved nodes then step.end", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    const types: string[] = [];
    for await (const event of graph.stream({ resume: { checkpoint, answers: [yes("1:approve")] } }))
      types.push(event.type + (event.type === "node.end" ? ":" + event.node : ""));
    expect(types).toEqual(["graph.started", "node.end:approve", "step.end", "step.start", "node.end:refund", "step.end", "graph.end"]);
  });

  it("a resolution that is not an object fails with InvalidData, as on a run", async () => {
    const bad = defineNodeInterruption({ id: "bad", version: 1, responseSchema: z.unknown(), resolve: () => 42 as never });
    const graph = new Graph({ id: "g", state: { n: last(z.number().optional()) } })
      .node("a", (_s, ctx) => ctx.suspend(bad)).edge("a", END).interruption(bad).start("a");
    const { checkpoint } = suspendedOf(await graph.run({}));
    expect(await graph.run({ resume: { checkpoint, answers: [{ interrupt: { id: "0:a", definitionId: "bad" }, value: 1 }] } })).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "update", node: "a" } } });
  });

  it("a field set to undefined beside a suspended node is not a write on resume either", async () => {
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()), n: last(z.number().optional()) } })
      .node("clear", () => ({ n: undefined })).node("approve", (_s, ctx) => ctx.suspend(ask))
      .edge("clear", END).edge("approve", END).interruption(ask).start(["clear", "approve"]);
    const { checkpoint } = suspendedOf(await graph.run({ n: 1 }));
    const resumed = await graph.run({ resume: { checkpoint, answers: [yesAsk("0:approve")] } });
    expect(resumed.state).toEqual({ approved: true, n: 1 });
  });
});

describe("recover a crashed run", () => {
  afterEach(() => { vi.useRealTimers(); });
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
  };
  /** a -> b -> c; `b` may wait for `gate` on its first call. */
  const chain = (counts = { a: 0, b: 0, c: 0 }, gate?: (signal: AbortSignal) => Promise<void>) =>
    new Graph({ id: "chain", state: { log: append(z.string()) } })
      .node("a", async (_s, ctx) => { if (counts.a++ === 0 && gate) await gate(ctx.signal); return { log: "a" }; })
      .node("b", () => { counts.b++; return { log: "b" }; })
      .node("c", () => { counts.c++; return { log: "c" }; })
      .edge("a", "b").edge("b", "c").edge("c", END).start("a");
  /** Reads `events` up to `type`, then drops them without return(), as a crashed process would. */
  const crashAt = async (events: AsyncGenerator<{ type: string }, void>, type: string) => {
    let result: IteratorResult<{ type: string }, void>;
    do result = await events.next(); while (!result.done && result.value.type !== type);
  };
  const expireLease = () => vi.setSystemTime(Date.now() + GRAPH_RUN_LEASE_MS + 1);
  /** Fakes the clock and the heartbeat timers, so a dropped (crashed) run's timers end with the test. */
  const fakeClock = () => vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const recover = (graph: ReturnType<typeof chain>, store: GraphStore) =>
    graph.run({ recover: { runId: "r1" } }, { store });

  it("continues after its last stored step once its lease expired, without rerunning stored nodes", async () => {
    fakeClock();
    const counts = { a: 0, b: 0, c: 0 };
    const graph = chain(counts);
    const store = new MemoryGraphStore();
    await crashAt(graph.stream({}, { store, runId: "r1" }), "step.end");
    const crashed = (await store.get("chain", "r1"))!;
    expect(crashed).toMatchObject({ status: "running", leaseExpiresAt: expect.any(String) });
    expireLease();
    const done = await graph.run({ recover: { runId: "r1" } }, { store });
    expect(done).toMatchObject({ runId: "r1", status: "completed", state: { log: ["a", "b", "c"] }, startedAt: crashed.createdAt });
    expect(counts).toEqual({ a: 1, b: 1, c: 1 });
    expect(await store.get("chain", "r1")).toMatchObject({ status: "completed", leaseExpiresAt: null });
    expect((await store.steps("chain", "r1")).items.map((step) => step.index)).toEqual([0, 1, 2]);
  });

  it.each([
    ["changes the type", z.string().transform((text) => text.length), "abcd"],
    ["is not idempotent", z.string().transform((text) => text + "!"), "hi"],
  ] as const)("a run that crashed before its first step starts from its stored input once, when a transform %s", async (_case, schema, value) => {
    fakeClock();
    const graph = new Graph({ id: "transform", state: { n: last(schema as z.ZodType<unknown, string>), log: append(z.string()) } })
      .node("a", () => ({ log: "a" })).edge("a", END).start("a");
    const store = new MemoryGraphStore();
    const uncrashed = await graph.run({ n: value });
    await crashAt(graph.stream({ n: value }, { store, runId: "r1" }), "graph.started");
    expireLease();
    await expect(graph.run({ recover: { runId: "r1" } }, { store })).resolves.toMatchObject({ status: "completed", state: uncrashed.state });
  });

  it("a run that crashed after its last stored step completes without running a node again", async () => {
    fakeClock();
    const counts = { a: 0, b: 0, c: 0 };
    const graph = chain(counts);
    const store = new MemoryGraphStore();
    // The last step.end is the last event before graph.end, whose finish never happens.
    const events = graph.stream({}, { store, runId: "r1" });
    let ends = 0, result: IteratorResult<{ type: string }, void>;
    do result = await events.next(); while (!result.done && (result.value.type !== "step.end" || ++ends < 3));
    expireLease();
    await expect(recover(graph, store)).resolves.toMatchObject({ status: "completed", state: { log: ["a", "b", "c"] } });
    expect(counts).toEqual({ a: 1, b: 1, c: 1 });
  });

  it("a fan-in whose sources end in different steps is rebuilt from the stored steps", async () => {
    fakeClock();
    const counts: Record<string, number> = {};
    const node = (name: string) => () => { counts[name] = (counts[name] ?? 0) + 1; return { log: name }; };
    const graph = new Graph({ id: "fan", state: { log: append(z.string()) } })
      .node("a", node("a")).node("b", node("b")).node("c", node("c")).node("d", node("d")).node("e", node("e"))
      .edge("a", "c").edge("c", "d").edge(["b", "d"], "e").edge("e", END).start(["a", "b"]);
    const store = new MemoryGraphStore();
    // Steps 0 (a, b) and 1 (c) are stored: b already reached the join, d has not.
    const events = graph.stream({}, { store, runId: "r1" });
    let ends = 0, result: IteratorResult<{ type: string }, void>;
    do result = await events.next(); while (!result.done && (result.value.type !== "step.end" || ++ends < 2));
    expireLease();
    await expect(graph.run({ recover: { runId: "r1" } }, { store })).resolves.toMatchObject({ status: "completed" });
    expect(counts).toEqual({ a: 1, b: 1, c: 1, d: 1, e: 1 });
  });

  it("a store without renew is refused when the call starts", () => {
    const { renew: _renew, ...methods } = Object.fromEntries(
      (["create", "claim", "renew", "step", "finish", "get", "list", "steps", "agents", "delete", "close"] as const).map((name) => [name, async () => undefined]));
    expect(() => chain().stream({}, { store: methods as never })).toThrow(code("InvalidConfiguration"));
  });

  it("a run that failed only to store its outcome after its last allowed step completes on recover with the same maxSteps", async () => {
    const counts = { a: 0, b: 0, c: 0 };
    const graph = chain(counts);
    let refusals = 1;
    const store = new MemoryGraphStore();
    const finish = store.finish.bind(store);
    store.finish = async (graphId, runId, version, outcome) => {
      if (outcome.status === "completed" && refusals-- > 0) throw new Error("database down");
      return finish(graphId, runId, version, outcome);
    };
    expect(await graph.run({}, { store, runId: "r1", maxSteps: 3 })).toMatchObject({ status: "failed" });
    expect(await store.get("chain", "r1")).toMatchObject({ status: "failed" });
    // Nothing is left to run: the recover only writes the outcome.
    expect(await graph.run({ recover: { runId: "r1" } }, { store, maxSteps: 3 })).toMatchObject({ status: "completed", state: { log: ["a", "b", "c"] } });
    expect(counts).toEqual({ a: 1, b: 1, c: 1 });
    expect(await store.get("chain", "r1")).toMatchObject({ status: "completed", reason: null, error: null });
  });

  it("a recover whose next step is past maxSteps ends stopped, as a resume does", async () => {
    let failures = 1;
    const graph = new Graph({ id: "late", state: { log: append(z.string()) } })
      .node("a", () => ({ log: "a" })).node("b", () => { if (failures-- > 0) throw new Error("flaky"); return { log: "b" }; })
      .edge("a", "b").edge("b", END).start("a");
    const store = new MemoryGraphStore();
    expect(await graph.run({}, { store, runId: "r1" })).toMatchObject({ status: "failed", state: { log: ["a"] } });
    expect(await graph.run({ recover: { runId: "r1" } }, { store, maxSteps: 1 }))
      .toMatchObject({ status: "stopped", reason: "GraphStepLimit", error: null, state: { log: ["a"] } });
    expect(await store.get("late", "r1")).toMatchObject({ status: "stopped", reason: "GraphStepLimit", error: null });
  });

  it("Review Focus 1: two concurrent recovers, one conflicts", async () => {
    fakeClock();
    const counts = { a: 0, b: 0, c: 0 };
    const graph = chain(counts);
    const store = new MemoryGraphStore();
    await crashAt(graph.stream({}, { store, runId: "r1" }), "step.end");
    expireLease();
    const results = await Promise.allSettled([recover(graph, store), recover(graph, store)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: code("GraphRunConflict") });
    expect(counts).toEqual({ a: 1, b: 1, c: 1 });
  });

  it("a failed run is retried from the state before the failed step, as an Agent recover retries a failed execution", async () => {
    const counts = { a: 0, b: 0, c: 0 };
    const graph = new Graph({ id: "chain", state: { log: append(z.string()) } })
      .node("a", () => { counts.a++; return { log: "a" }; })
      .node("b", () => { if (counts.b++ === 0) throw new Error("flaky"); return { log: "b" }; })
      .node("c", () => { counts.c++; return { log: "c" }; })
      .edge("a", "b").edge("b", "c").edge("c", END).start("a");
    const store = new MemoryGraphStore();
    const failed = await graph.run({}, { store, runId: "r1" });
    expect(failed).toMatchObject({ status: "failed", reason: "GraphNodeFailed", state: { log: ["a"] } });
    const events = [];
    for await (const event of graph.stream({ recover: { runId: "r1" } }, { store })) events.push(event);
    expect(events.at(-1)).toMatchObject({
      type: "graph.end", outcome: { runId: "r1", status: "completed", reason: null, error: null, state: { log: ["a", "b", "c"] }, startedAt: failed.startedAt },
    });
    // The step that failed runs again; the stored step before it does not.
    expect(events.find((event) => event.type === "step.start")).toMatchObject({ step: 1, nodes: ["b"] });
    expect(counts).toEqual({ a: 1, b: 2, c: 1 });
    expect(await store.get("chain", "r1")).toMatchObject({ status: "completed", reason: null, error: null, leaseExpiresAt: null });
    expect((await store.steps("chain", "r1")).items.map((step) => step.index)).toEqual([0, 1, 2]);
  });

  it("a failed run that fails again stays failed and can be retried again; two concurrent retries, one conflicts", async () => {
    let fail = 2;
    const graph = new Graph({ id: "g", state: { log: append(z.string()) } })
      .node("a", () => { if (fail-- > 0) throw new Error("flaky"); return { log: "a" }; }).edge("a", END).start("a");
    const store = new MemoryGraphStore();
    await graph.run({}, { store, runId: "r1" });
    await expect(graph.run({ recover: { runId: "r1" } }, { store })).resolves.toMatchObject({ status: "failed", reason: "GraphNodeFailed" });
    const results = await Promise.allSettled([graph.run({ recover: { runId: "r1" } }, { store }), graph.run({ recover: { runId: "r1" } }, { store })]);
    expect(results.find((result) => result.status === "fulfilled")).toMatchObject({ value: { status: "completed", state: { log: ["a"] } } });
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: code("GraphRunConflict") });
  });

  it("a cancelled or stopped run rejects GraphRunConflict and changes nothing, as an Agent's AlreadyTerminal", async () => {
    const store = new MemoryGraphStore();
    for (const [runId, outcome] of [["cancelled", { status: "cancelled", reason: "stop" }], ["stopped", { status: "stopped", reason: "GraphStepLimit" }]] as const) {
      const run = await store.create({ graphId: "chain", runId, input: {} });
      const ended = await store.finish("chain", runId, run.version, outcome);
      await expect(chain().run({ recover: { runId } }, { store })).rejects.toEqual(code("GraphRunConflict"));
      expect(await store.get("chain", runId)).toEqual(ended);
    }
  });

  it("Review Focus 2: a live lease, a completed run and a missing run reject and change nothing", async () => {
    fakeClock();
    const graph = chain();
    const store = new MemoryGraphStore();
    await crashAt(graph.stream({}, { store, runId: "r1" }), "step.end");
    const live = await store.get("chain", "r1");
    await expect(recover(graph, store)).rejects.toEqual(code("GraphRunConflict"));
    expect(await store.get("chain", "r1")).toEqual(live);
    await graph.run({}, { store, runId: "done" });
    const completed = await store.get("chain", "done");
    await expect(graph.run({ recover: { runId: "done" } }, { store })).rejects.toEqual(code("GraphRunConflict"));
    expect(await store.get("chain", "done")).toEqual(completed);
    await expect(graph.run({ recover: { runId: "missing" } }, { store })).rejects.toEqual(code("GraphRunNotFound"));
    await expect(graph.run({ recover: { runId: "r1" } }, { store, scope: { userId: "other" } })).rejects.toEqual(code("GraphRunNotFound"));
  });

  it("a run that crashed inside a resumed step suspends again at its interrupt", async () => {
    fakeClock();
    const counter = { approve: 0, audit: 0 };
    const graph = refundGraph(counter);
    const store = new MemoryGraphStore();
    await graph.run({ amount: 500 }, { store, runId: "r1" });
    await crashAt(graph.stream({ resume: { runId: "r1", answers: [yes("1:approve")] } }, { store }), "graph.started");
    expireLease();
    const again = await graph.run({ recover: { runId: "r1" } }, { store });
    expect(again).toMatchObject({ status: "suspended", interrupts: [expect.objectContaining({ id: "1:approve" })] });
    // The whole resumed step runs again: the suspended node asks again and its sibling reruns.
    expect(counter).toEqual({ approve: 2, audit: 2 });
    const done = await graph.run({ resume: { runId: "r1", answers: [yes("1:approve")] } }, { store });
    expect(done).toMatchObject({ status: "completed", state: { approved: true, log: ["check", "audit", "refund"] } });
  });

  it("a recover input with other keys, a missing store or a runId option, and a state field named recover are rejected", () => {
    const graph = chain();
    const store = new MemoryGraphStore();
    expect(() => graph.stream({ recover: { runId: "r1" }, extra: 1 } as never, { store })).toThrow(code("InvalidConfiguration"));
    expect(() => graph.stream({ recover: { runId: "r1", answers: [] } } as never, { store })).toThrow(code("InvalidConfiguration"));
    expect(() => graph.stream({ recover: null } as never, { store })).toThrow(code("InvalidConfiguration"));
    expect(() => graph.stream({ recover: { runId: "r1" } })).toThrow(code("InvalidConfiguration"));
    expect(() => graph.stream({ recover: { runId: "r1" } }, { store, runId: "r2" })).toThrow(code("InvalidConfiguration"));
    expect(() => new Graph({ id: "g", state: { recover: last(z.string()) } })).toThrow(code("GraphInvalid"));
  });

  it("a heartbeat keeps the lease of a node that runs longer than the lease, so a recover conflicts", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const started = deferred(), release = deferred();
    const counts = { a: 0, b: 0, c: 0 };
    const graph = chain(counts, async () => { started.resolve(); await release.promise; });
    const store = new MemoryGraphStore();
    const running = graph.run({}, { store, runId: "r1" });
    await started.promise;
    await vi.advanceTimersByTimeAsync(GRAPH_RUN_LEASE_MS + 1);
    expect(Date.parse((await store.get("chain", "r1"))!.leaseExpiresAt!)).toBeGreaterThan(Date.now());
    await expect(recover(graph, store)).rejects.toEqual(code("GraphRunConflict"));
    release.resolve();
    await expect(running).resolves.toMatchObject({ status: "completed", state: { log: ["a", "b", "c"] } });
    expect(counts).toEqual({ a: 1, b: 1, c: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a recovered run fences its old writer: the next renew conflicts, the old node is aborted and nothing more is written", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const started = deferred();
    let aborted: unknown;
    const graph = chain(undefined, (signal) => new Promise((_resolve, reject) => {
      started.resolve();
      signal.addEventListener("abort", () => { aborted = signal.reason; reject(signal.reason); }, { once: true });
    }));
    const store = new MemoryGraphStore();
    const old = graph.run({}, { store, runId: "r1" });
    const failure = expect(old).rejects.toEqual(expect.objectContaining({ code: "GraphRunConflict", message: expect.stringContaining("another writer") }));
    await started.promise;
    expireLease();
    await expect(recover(graph, store)).resolves.toMatchObject({ status: "completed" });
    const recovered = await store.get("chain", "r1");
    const writes = ["renew", "step", "finish"].map((method) => vi.spyOn(store, method as "renew"));
    await vi.advanceTimersByTimeAsync(GRAPH_RUN_LEASE_MS / 3);
    await failure;
    expect(aborted).toMatchObject({ code: "GraphRunConflict" });
    expect(writes.map((spy) => spy.mock.calls.length)).toEqual([1, 0, 0]);
    await expect(writes[0]!.mock.results[0]!.value).rejects.toEqual(code("GraphRunConflict"));
    expect(await store.get("chain", "r1")).toEqual(recovered);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a writer whose renews keep failing stops before its lease expires, so a recover never overlaps it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const started = deferred();
    const counts = { a: 0, b: 0, c: 0 };
    let abortedAt = Number.POSITIVE_INFINITY;
    const graph = chain(counts, (signal) => new Promise((_resolve, reject) => {
      started.resolve();
      signal.addEventListener("abort", () => { abortedAt = Date.now(); reject(signal.reason); }, { once: true });
    }));
    const store = new MemoryGraphStore();
    const renew = vi.spyOn(store, "renew").mockRejectedValue(new Error("db down"));
    const old = graph.run({}, { store, runId: "r1" });
    const failure = expect(old).rejects.toEqual(expect.objectContaining({ code: "GraphRunConflict", message: expect.stringContaining("lease") }));
    await started.promise;
    const expiry = Date.parse((await store.get("chain", "r1"))!.leaseExpiresAt!);
    await vi.advanceTimersByTimeAsync(GRAPH_RUN_LEASE_MS - 1);
    await failure;
    expect(abortedAt).toBeLessThan(expiry);
    expect(renew.mock.calls.length).toBeGreaterThan(3);
    // Until expiry the lease is live, so no recover can start while the old node might still run.
    await expect(recover(graph, store)).rejects.toEqual(code("GraphRunConflict"));
    vi.setSystemTime(expiry + 1);
    renew.mockRestore();
    await expect(recover(graph, store)).resolves.toMatchObject({ status: "completed", state: { log: ["a", "b", "c"] } });
    expect(counts).toEqual({ a: 2, b: 1, c: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a renew that committed but whose answer was lost is adopted: the run continues and completes, unfenced", async () => {
    fakeClock();
    const started = deferred(), release = deferred();
    const graph = chain(undefined, async () => { started.resolve(); await release.promise; });
    const store = new MemoryGraphStore();
    const commit = store.renew.bind(store);
    const renew = vi.spyOn(store, "renew").mockImplementationOnce(async (...args) => { await commit(...args); throw new Error("connection reset"); });
    const running = graph.run({}, { store, runId: "r1" });
    await started.promise;
    // Past the first lease: the first renew's answer was lost, later ones must start from the version it stored.
    await vi.advanceTimersByTimeAsync(GRAPH_RUN_LEASE_MS + 1);
    expect(renew.mock.calls.length).toBe(3);
    release.resolve();
    await expect(running).resolves.toMatchObject({ status: "completed", state: { log: ["a", "b", "c"] } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a step or finish write that committed but whose answer was lost is adopted, and the run completes", async () => {
    for (const method of ["step", "finish"] as const) {
      const store = new MemoryGraphStore();
      const commit = (store[method] as (...args: unknown[]) => Promise<unknown>).bind(store);
      vi.spyOn(store, method).mockImplementationOnce(async (...args: unknown[]) => { await commit(...args); throw new Error("connection reset"); });
      await expect(chain().run({}, { store, runId: "r1" })).resolves.toMatchObject({ status: "completed", state: { log: ["a", "b", "c"] } });
      expect(await store.get("chain", "r1")).toMatchObject({ status: "completed" });
      expect((await store.steps("chain", "r1")).items).toHaveLength(3);
    }
  });

  it("a failed write that did not commit is reported, and one that another writer overtook fences this writer", async () => {
    const store = new MemoryGraphStore();
    vi.spyOn(store, "step").mockRejectedValueOnce(new Error("db down"));
    await expect(chain().run({}, { store, runId: "r1" })).rejects.toThrow("db down");
    expect(await store.get("chain", "r1")).toMatchObject({ status: "failed" });
    const overtaken = new MemoryGraphStore();
    const renew = overtaken.renew.bind(overtaken);
    // Another writer moves the run on twice while this writer's step write fails.
    vi.spyOn(overtaken, "step").mockImplementationOnce(async (graphId, runId, version) => {
      await renew(graphId, runId, version);
      await renew(graphId, runId, version + 1);
      throw new Error("connection reset");
    });
    await expect(chain().run({}, { store: overtaken, runId: "r1" })).rejects.toEqual(code("GraphRunConflict"));
  });

  it("a failed renew is not taken for its own write once its lease is nearly out: a recover's claim fences this writer", async () => {
    fakeClock();
    const started = deferred();
    const graph = chain(undefined, (signal) => new Promise((_resolve, reject) => {
      started.resolve();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const store = new MemoryGraphStore();
    // The renew fails without committing while a recover, whose clock says the lease expired, claims the run.
    vi.spyOn(store, "renew").mockImplementationOnce(async (graphId, runId, version) => {
      expireLease();
      await store.claim(graphId, runId, version);
      throw new Error("connection reset");
    });
    let result: unknown = "running";
    graph.run({}, { store, runId: "r1" }).then(() => { result = "completed"; }, (error: unknown) => { result = error; });
    await started.promise;
    await vi.advanceTimersByTimeAsync(GRAPH_RUN_LEASE_MS / 3);
    expect(result).toEqual(expect.objectContaining({ code: "GraphRunConflict", message: expect.stringContaining("another writer") }));
  });

  it("a failed renew whose run cannot be read back is retried until the lease deadline, as before", async () => {
    fakeClock();
    const started = deferred();
    const graph = chain(undefined, (signal) => new Promise((_resolve, reject) => {
      started.resolve();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const store = new MemoryGraphStore();
    const renew = vi.spyOn(store, "renew").mockRejectedValue(new Error("db down"));
    const old = graph.run({}, { store, runId: "r1" });
    const failure = expect(old).rejects.toEqual(expect.objectContaining({ code: "GraphRunConflict", message: expect.stringContaining("lease") }));
    await started.promise;
    const get = vi.spyOn(store, "get").mockRejectedValue(new Error("db down"));
    await vi.advanceTimersByTimeAsync(GRAPH_RUN_LEASE_MS - 1);
    await failure;
    expect(renew.mock.calls.length).toBeGreaterThan(3);
    expect(get.mock.calls.length).toBe(renew.mock.calls.length);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a failed write whose run is gone reports the write's error", async () => {
    const store = new MemoryGraphStore();
    vi.spyOn(store, "step").mockImplementationOnce(async (graphId, runId) => {
      await store.delete(graphId, runId);
      throw new Error("connection reset");
    });
    await expect(chain().run({}, { store, runId: "r1" })).rejects.toThrow("connection reset");
  });

  it("a renew that fails after the consumer stopped reading does not stop the run, and no timer outlives it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const store = new MemoryGraphStore();
    let failRenew!: (error: Error) => void;
    const renew = vi.spyOn(store, "renew").mockImplementation(() => new Promise((_resolve, reject) => { failRenew = reject; }));
    const events = chain().stream({}, { store, runId: "r1" });
    await events.next();
    await vi.advanceTimersByTimeAsync(GRAPH_RUN_LEASE_MS / 3);
    expect(renew).toHaveBeenCalledTimes(1);
    await events.return();
    // The run goes on without its consumer; its step writes wait behind the renew.
    failRenew(new Error("db down"));
    await vi.waitFor(async () => expect(await store.get("chain", "r1")).toMatchObject({ status: "completed", state: { log: ["a", "b", "c"] } }));
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(GRAPH_RUN_LEASE_MS);
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it("a recovered run fences its old writer: the old engine's next step write conflicts and it writes nothing more", async () => {
    fakeClock();
    const started = deferred(), release = deferred();
    const graph = chain(undefined, async () => { started.resolve(); await release.promise; });
    const store = new MemoryGraphStore();
    const old = graph.run({}, { store, runId: "r1" });
    await started.promise;
    expireLease();
    await expect(recover(graph, store)).resolves.toMatchObject({ status: "completed" });
    const recovered = await store.get("chain", "r1");
    const writes = ["renew", "step", "finish"].map((method) => vi.spyOn(store, method as "renew"));
    release.resolve();
    await expect(old).rejects.toEqual(code("GraphRunConflict"));
    expect(writes.map((spy) => spy.mock.calls.length)).toEqual([0, 1, 0]);
    expect(await store.get("chain", "r1")).toEqual(recovered);
  });
});
