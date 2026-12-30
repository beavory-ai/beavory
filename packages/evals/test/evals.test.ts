import { Agent, Controller, createTool, HumanMessage, type Tool } from "@beavory/core";
import { MockModel, type MockModelScript } from "@beavory/core/testing";
import { CodeModePlugin } from "@beavory/code-mode";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { defineScorer, Evals, judge, type EvalExperiment, type EvalsOptions } from "../src/index.js";
import { MemoryEvalStore } from "../src/memory-store.js";
import * as entry from "../src/index.js";
import { EVAL_LEASE_MS } from "../src/store-state.js";

let ids = 0;
const code = (value: string) => expect.objectContaining({ code: value });
const call = (order: number): MockModelScript => ({ toolCalls: [{ name: "refund", input: { order } }] });
const refunding = (create = createTool) => create({ name: "refund", description: "Refund", inputSchema: z.object({ order: z.number() }), execute: vi.fn(() => "real") }) as unknown as Tool;
const agentOf = (scripts: MockModelScript[], more: object = {}) => {
  const model = new MockModel(scripts);
  return { model, agent: new Agent({ id: `support-${++ids}`, model, tools: { refund: refunding() }, ...more }) as Agent<any, any, any> };
};
/** Evals with a dataset "d" of `cases` cases "c0", "c1"… */
async function setup(scripts: MockModelScript[], { cases = 1, more = {}, scorerIds = [], scope, store: given, ...options }: Partial<EvalsOptions> & { store?: MemoryEvalStore; cases?: number; more?: object; scorerIds?: string[]; scope?: Record<string, string> } = {}) {
  const { agent, model } = agentOf(scripts, more), store = given ?? new MemoryEvalStore();
  const evals = new Evals({ storage: { evals: async () => store }, agents: [agent], ...options });
  await evals.datasets.create({ id: "d", agentId: agent.id, scorers: scorerIds, scope });
  for (let i = 0; i < cases; i++) await evals.cases.create({ id: `c${i}`, datasetId: "d", input: `Case ${i}` });
  return { evals, store, agent, model };
}
const hello = (count: number) => Array.from({ length: count }, (): MockModelScript => ({ text: "Hello" }));
const ended = (evals: Evals, id: string, status: EvalExperiment["status"]) => vi.waitFor(async () => {
  const experiment = await evals.experiments.get(id);
  expect(experiment!.status).toBe(status);
  return experiment!;
});

it("runs every case as often as asked and counts", async () => {
  const { evals, agent, model } = await setup(hello(6), { cases: 3 });
  await evals.cases.update("c1", { expected: { includes: ["goodbye"] } });
  const experiment = await evals.experiments.run({ datasetId: "d", repeat: 2 });
  expect(experiment).toMatchObject({
    status: "completed", agentId: agent.id, model: model.ref, repeat: 2, caseIds: expect.any(Array), tools: ["refund"], realTools: [], leaseExpiresAt: null,
    summary: { total: 6, passed: 4, failed: 2, errors: 0, waiting: 0, unchecked: 4 },
  });
  expect((await evals.experiments.results(experiment.id, { status: "failed" })).items.map(({ caseId, repetition }) => [caseId, repetition]).sort()).toEqual([["c1", 0], ["c1", 1]]);
  expect((await evals.experiments.list({ datasetId: "d" })).items).toEqual([experiment]);
});

it("runs at most `concurrency` cases at a time", async () => {
  let now = 0, most = 0;
  const slow = defineScorer({ id: "slow", score: async () => { most = Math.max(most, ++now); await new Promise((done) => setTimeout(done, 50)); now--; return 1; } });
  const { evals } = await setup(hello(12), { cases: 6, scorers: [slow], scorerIds: ["slow"] });
  await evals.experiments.run({ datasetId: "d", concurrency: 2 });
  expect(most).toBe(2);
  now = most = 0;
  await evals.experiments.run({ datasetId: "d" });
  expect(most).toBe(4);
});

it("refuses counts that would exhaust memory", async () => {
  const { evals } = await setup(hello(1));
  for (const count of [{ repeat: 1001 }, { concurrency: 101 }, { repeat: 0 }, { concurrency: 1.5 }])
    await expect(evals.experiments.start({ datasetId: "d", ...count })).rejects.toEqual(code("InvalidConfiguration"));
  expect((await evals.experiments.list({ datasetId: "d" })).items).toEqual([]);
});

/** Holds the first call of a store's method until `open`. */
function gate(store: MemoryEvalStore, method: "createExperiment" | "claimExperiment" | "finishExperiment") {
  const original = store[method].bind(store) as (...args: unknown[]) => Promise<never>, reached = Promise.withResolvers<void>(), opened = Promise.withResolvers<void>();
  vi.spyOn(store, method).mockImplementationOnce(async (...args: unknown[]) => { reached.resolve(); await opened.promise; return original(...args); });
  return { reached: reached.promise, open: opened.resolve };
}

it("close waits for a start or continue in progress, so that nothing stays running", async () => {
  const store = new MemoryEvalStore(), { evals, agent } = await setup([{ text: "Hi", gate: new Promise(() => { }) }], { store });
  const creating = gate(store, "createExperiment"), starting = evals.experiments.start({ datasetId: "d" });
  await creating.reached;
  let closed = false;
  const closing = evals.close().then(() => { closed = true; });
  await new Promise((done) => setTimeout(done, 20));
  expect(closed).toBe(false);
  creating.open();
  await closing;
  const { id } = await starting;
  expect(await store.getExperiment(id)).toMatchObject({ status: "failed", error: { code: "Disposed" }, leaseExpiresAt: null });

  const next = new Evals({ storage: { evals: async () => store }, agents: [agent] }), claiming = gate(store, "claimExperiment"), continuing = next.experiments.continue(id);
  await claiming.reached;
  const ending = next.close();
  claiming.open();
  await ending;
  await continuing;
  expect((await store.getExperiment(id))!.status).toBe("failed");
});

it("cancels an experiment that is just failing", async () => {
  const store = new MemoryEvalStore(), { evals } = await setup(hello(1), { store });
  vi.spyOn(store, "getCase").mockRejectedValue(new Error("connection lost"));
  const failing = gate(store, "finishExperiment"), { id } = await evals.experiments.start({ datasetId: "d" });
  await failing.reached;
  const cancelling = evals.experiments.cancel(id);
  await new Promise((done) => setTimeout(done, 5));
  failing.open();
  expect((await cancelling).status).toBe("cancelled");
});

it("start resolves while it runs", async () => {
  let open!: () => void;
  const { evals } = await setup([{ text: "Hi", gate: new Promise((done) => { open = done; }) }]);
  const experiment = await evals.experiments.start({ datasetId: "d" });
  expect(experiment).toMatchObject({ status: "running", summary: { total: 1, passed: 0 } });
  open();
  expect((await ended(evals, experiment.id, "completed")).summary.passed).toBe(1);
});

it("waits for a missing result, keeps the answer on the case and continues without paying again", async () => {
  // A script for each model call: both repetitions ask, "c1" answers at once, and then both repetitions end.
  const { evals, model } = await setup([call(1), call(1), { text: "Refunded" }, { text: "Refunded" }]);
  const waiting = await evals.experiments.run({ datasetId: "d", repeat: 2 });
  expect(waiting).toMatchObject({ status: "waiting", summary: { waiting: 2, passed: 0 }, endedAt: null });
  const [result] = (await evals.experiments.results(waiting.id)).items;
  expect(result!.waitingFor).toEqual([{ kind: "tool", tool: "refund", arguments: { order: 1 } }]);
  const answer = { tool: "refund", arguments: { order: 1 }, output: { ok: true } };
  expect(await evals.experiments.answer(waiting.id, { resultId: result!.id, answers: [answer] })).toMatchObject({ status: "running" });
  expect((await ended(evals, waiting.id, "completed")).summary).toMatchObject({ passed: 2, waiting: 0 });
  expect((await evals.cases.get("c0"))!.toolResults).toEqual([answer]);
  expect(model.calls).toHaveLength(4);
  await expect(evals.experiments.answer(waiting.id, { resultId: result!.id, answers: [answer] })).rejects.toEqual(code("EvalConflict"));
  await expect(evals.experiments.answer(waiting.id, { resultId: "other", answers: [answer] })).rejects.toEqual(code("EvalResultNotFound"));
});

it("finishes the other cases while one waits", async () => {
  const { evals } = await setup([call(1), ...hello(2)], { cases: 3 });
  expect((await evals.experiments.run({ datasetId: "d", concurrency: 1 })).summary).toMatchObject({ passed: 2, waiting: 1 });
});

it("continues after a crash with only what has no result", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    class CrashingStore extends MemoryEvalStore {
      saves = 0;
      override async saveResult(...args: Parameters<MemoryEvalStore["saveResult"]>) {
        if (++this.saves > 2) throw new Error("killed");
        return super.saveResult(...args);
      }
      // A killed process says nothing at the end.
      override async finishExperiment(...args: Parameters<MemoryEvalStore["finishExperiment"]>) {
        if (this.saves === 3) throw new Error("killed");
        return super.finishExperiment(...args);
      }
    }
    const store = new CrashingStore(), { evals, agent, model } = await setup(hello(7), { cases: 5, store });
    await expect(evals.experiments.run({ datasetId: "d", concurrency: 1 })).rejects.toThrow("killed");
    const [{ id }] = (await store.listExperiments({ datasetId: "d" })).items as [EvalExperiment];
    expect(await store.getExperiment(id)).toMatchObject({ status: "running", summary: { passed: 2 } });
    store.saves = -10;
    // The next process.
    const next = new Evals({ storage: { evals: async () => store }, agents: [agent] });
    await expect(next.experiments.continue(id)).rejects.toEqual(code("EvalConflict"));
    vi.setSystemTime(Date.now() + EVAL_LEASE_MS + 1);
    await next.experiments.continue(id, { concurrency: 1 });
    expect((await ended(next, id, "completed")).summary.passed).toBe(5);
    // Three calls before the crash, one of them lost with it, and three after.
    expect(model.calls).toHaveLength(6);
  } finally { vi.useRealTimers(); }
});

it("stores a failure of its own, which continue takes up at once", async () => {
  const store = new MemoryEvalStore(), { evals } = await setup(hello(3), { cases: 2, store });
  const broken = vi.spyOn(store, "getCase").mockRejectedValue(new Error("Database is gone"));
  await expect(evals.experiments.run({ datasetId: "d" })).rejects.toThrow("Database is gone");
  broken.mockRestore();
  const [failed] = (await evals.experiments.list({ datasetId: "d" })).items;
  expect(failed).toMatchObject({ status: "failed", error: { message: "Database is gone" } });
  await evals.experiments.continue(failed!.id);
  expect((await ended(evals, failed!.id, "completed")).summary.passed).toBe(2);
});

it("continue runs only the results that broke again and keeps what they cost", async () => {
  const { evals, model } = await setup([{ text: "Hi" }, { error: new Error("busy") }, { text: "Hi" }, { text: "Hi again" }], { cases: 3 });
  const first = await evals.experiments.run({ datasetId: "d", concurrency: 1 });
  expect(first).toMatchObject({ status: "completed", summary: { passed: 2, errors: 1 } });
  const before = (await evals.experiments.results(first.id)).items;
  // It ended: only `continue` takes it up again.
  await expect(evals.experiments.cancel(first.id)).rejects.toEqual(code("EvalConflict"));
  expect(await evals.experiments.get(first.id)).toEqual(first);
  expect(await evals.experiments.continue(first.id)).toMatchObject({ status: "running", endedAt: null });
  const done = await ended(evals, first.id, "completed");
  expect(done.summary).toMatchObject({ passed: 3, errors: 0, usage: { metrics: { inputTokens: { totalAttempts: 4 } } } });
  expect(model.calls).toHaveLength(4);
  const after = (await evals.experiments.results(first.id)).items;
  expect(after.filter(({ text }) => text !== "Hi again")).toEqual(before.filter(({ status }) => status === "passed"));
  await expect(evals.experiments.continue(first.id)).rejects.toEqual(code("EvalConflict"));
});

it("cancels and keeps finished results", async () => {
  const { evals } = await setup([{ text: "Hi" }, { gate: new Promise(() => { }) }], { cases: 2 });
  const { id } = await evals.experiments.start({ datasetId: "d", concurrency: 1 });
  await vi.waitFor(async () => expect((await evals.experiments.get(id))!.summary.passed).toBe(1));
  expect(await evals.experiments.cancel(id)).toMatchObject({ status: "cancelled", summary: { passed: 1 } });
  expect((await evals.experiments.results(id)).items).toHaveLength(1);
  for (const change of [() => evals.experiments.cancel(id), () => evals.experiments.continue(id)]) await expect(change()).rejects.toEqual(code("EvalConflict"));
});

it("cancels a waiting experiment, and one whose signal is aborted", async () => {
  const { evals } = await setup([call(1), { gate: new Promise(() => { }) }]);
  const waiting = await evals.experiments.run({ datasetId: "d" });
  expect(await evals.experiments.cancel(waiting.id)).toMatchObject({ status: "cancelled" });
  const stop = new AbortController(), running = evals.experiments.run({ datasetId: "d", signal: stop.signal });
  setTimeout(() => stop.abort(), 10);
  expect(await running).toMatchObject({ status: "cancelled" });
});

it("does not let a second process take a running experiment, and leaves the case as it is", async () => {
  const { evals, store, agent } = await setup([call(1), { gate: new Promise(() => { }) }], { cases: 2 });
  const { id } = await evals.experiments.start({ datasetId: "d", concurrency: 1 });
  await vi.waitFor(async () => expect((await evals.experiments.get(id))!.summary.waiting).toBe(1));
  const other = new Evals({ storage: { evals: async () => store }, agents: [agent] }), [result] = (await other.experiments.results(id)).items;
  for (const take of [
    () => other.experiments.continue(id), () => other.experiments.cancel(id),
    () => other.experiments.answer(id, { resultId: result!.id, answers: [{ tool: "refund", anyArguments: true, output: 1 }] }),
  ])
    await expect(take()).rejects.toEqual(code("EvalConflict"));
  expect((await other.cases.get(result!.caseId))!.toolResults).toEqual([]);
  await evals.close();
});

it("stops with close, for the next process to continue", async () => {
  const { evals, store, agent, model } = await setup([{ gate: new Promise(() => { }) }, { text: "Hi" }]);
  const { id } = await evals.experiments.start({ datasetId: "d" });
  await vi.waitFor(() => expect(model.calls).toHaveLength(1));
  await evals.close();
  expect(await store.getExperiment(id)).toMatchObject({ status: "failed", error: { code: "Disposed" } });
  await expect(evals.experiments.start({ datasetId: "d" })).rejects.toEqual(code("Disposed"));
  const next = new Evals({ storage: { evals: async () => store }, agents: [agent] });
  await next.experiments.continue(id);
  await ended(next, id, "completed");
});

it("refuses to continue when what it tests changed", async () => {
  const store = new MemoryEvalStore(), scorer = (criteria: string, min = 0.5) => judge({ id: "polite", model: new MockModel([]), criteria, min });
  const { evals } = await setup([call(1)], { store, scorers: [scorer("Polite")], scorerIds: ["polite"], more: { instructions: "Help." } });
  const { id } = await evals.experiments.run({ datasetId: "d" }), { agentId } = (await evals.experiments.get(id))!;
  const other = async (more: object, options: object) => {
    const same = { id: agentId };
    // The stored experiment names its agent, so each changed agent takes that id in a store of its own process.
    vi.resetModules();
    const [core, { Evals: OtherEvals }, { MockModel: OtherModel }] = await Promise.all([import("@beavory/core"), import("../src/index.js"), import("@beavory/core/testing")]);
    const agent = new core.Agent({ ...same, model: new OtherModel([]), instructions: "Help.", tools: { refund: refunding(core.createTool) }, ...more } as never);
    return new OtherEvals({ storage: { evals: async () => store as never }, agents: [agent as never], scorers: [scorer("Polite")] as never, ...options }).experiments.continue(id);
  };
  await expect(other({ instructions: "Help fast." }, {})).rejects.toEqual(code("EvalChanged"));
  await expect(other({ tools: {} }, {})).rejects.toEqual(code("EvalChanged"));
  await expect(other({}, { scorers: [scorer("Very polite")] })).rejects.toEqual(code("EvalChanged"));
  await expect(other({}, { scorers: [scorer("Polite", 0.9)] })).rejects.toEqual(code("EvalChanged"));
  await expect(other({}, { realTools: { [agentId]: ["refund"] } })).rejects.toEqual(code("EvalChanged"));
  expect(await other({}, {})).toMatchObject({ status: "running" });
});

it("continues with the instructions it was given when the agent's own change, but not with other tools", async () => {
  const store = new MemoryEvalStore(), { evals } = await setup([call(1), call(1)], { store, more: { instructions: "Help." } });
  const { id, agentId } = await evals.experiments.run({ datasetId: "d", instructions: "Apologise first." });
  const other = async (more: object) => {
    vi.resetModules();
    const [core, { Evals: OtherEvals }, { MockModel: OtherModel }] = await Promise.all([import("@beavory/core"), import("../src/index.js"), import("@beavory/core/testing")]);
    const agent = new core.Agent({ id: agentId, model: new OtherModel([]), instructions: "Help fast.", tools: { refund: refunding(core.createTool) }, ...more } as never);
    return new OtherEvals({ storage: { evals: async () => store as never }, agents: [agent as never] }).experiments.continue(id);
  };
  await expect(other({ tools: {} })).rejects.toEqual(code("EvalChanged"));
  expect(await other({})).toMatchObject({ status: "running" });
});

it("needs an adapter again that the agent cannot find, and takes no other model", async () => {
  const { evals } = await setup([]), elsewhere = (modelId: string, scripts: MockModelScript[]) => {
    const inner = new MockModel(scripts), ref = { providerId: "elsewhere", modelId };
    return { ref, validate: () => { }, stream: (request: never, context: never) => inner.stream({ ...(request as object), model: inner.ref } as never, context) };
  };
  const { id, model } = await evals.experiments.run({ datasetId: "d", model: elsewhere("a", [call(1)]) });
  expect(model).toEqual({ providerId: "elsewhere", modelId: "a" });
  await evals.cases.update("c0", { toolResults: [{ tool: "refund", anyArguments: true, output: 1 }] });
  await expect(evals.experiments.continue(id)).rejects.toEqual(code("InvalidConfiguration"));
  await expect(evals.experiments.continue(id, { model: elsewhere("b", []) })).rejects.toEqual(code("InvalidConfiguration"));
  await evals.experiments.continue(id, { model: elsewhere("a", [{ text: "Refunded" }]) });
  expect((await ended(evals, id, "completed")).summary.passed).toBe(1);
});

it("runs with another model and its options", async () => {
  const { evals, model } = await setup([]), other = new MockModel(hello(1));
  expect(await evals.experiments.run({ datasetId: "d", model: other.withModel("mini"), modelOptions: { temperature: 0 } })).toMatchObject({ model: { modelId: "mini" }, modelOptions: { temperature: 0 }, summary: { passed: 1 } });
  expect(other.calls[0]!).toMatchObject({ options: { temperature: 0 } });
  expect(model.calls).toHaveLength(0);
});

it("refuses a wrong setup in the constructor", () => {
  const { agent } = agentOf([]), store = new MemoryEvalStore(), scorer = defineScorer({ id: "a", score: () => 1 });
  for (const options of [
    { agents: [] }, { agents: [agent, agent] }, { realTools: { other: ["refund"] } }, { scorers: [scorer, scorer] }, { storage: {} },
    { agents: [{ id: "old", generate: () => { } }] },
  ])
    expect(() => new Evals({ storage: { evals: async () => store }, agents: [agent], ...options } as never)).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});

it("refuses an unknown real tool or scorer and an empty dataset before any model call", async () => {
  const { evals, store, agent, model } = await setup(hello(3));
  for (const options of [{ repeat: 0 }, { concurrency: 1.5 }]) await expect(evals.experiments.start({ datasetId: "d", ...options })).rejects.toEqual(code("InvalidConfiguration"));
  await expect(new Evals({ storage: { evals: async () => store }, agents: [agent], realTools: { [agent.id]: ["refnd"] } }).experiments.start({ datasetId: "d" })).rejects.toThrow("refnd");
  await evals.datasets.update("d", { scorers: ["polite"] });
  await expect(evals.experiments.start({ datasetId: "d" })).rejects.toThrow("polite");
  await evals.datasets.update("d", { scorers: [] });
  await evals.cases.delete("c0");
  await expect(evals.experiments.start({ datasetId: "d" })).rejects.toThrow("no cases");
  await expect(evals.experiments.start({ datasetId: "missing" })).rejects.toEqual(code("EvalDatasetNotFound"));
  expect(model.calls).toHaveLength(0);
  expect((await evals.experiments.list({ datasetId: "d" })).items).toEqual([]);
});

it("knows the tools of plugins and the paths of Code Mode", async () => {
  const { agent } = agentOf(hello(1), { tools: {} }), store = new MemoryEvalStore();
  const controller = new Controller({ id: `desk-${ids}`, agent, plugins: [new CodeModePlugin({ tools: { shop: [refunding()] } })] });
  await controller.initialize();
  const evals = new Evals({ storage: { evals: async () => store }, agents: [agent], realTools: { [agent.id]: ["shop.refund"] } });
  await evals.datasets.create({ id: "d", agentId: agent.id });
  await evals.cases.create({ datasetId: "d", input: "Hi" });
  expect(await evals.experiments.run({ datasetId: "d" })).toMatchObject({ tools: ["codemode"], realTools: ["shop.refund"], summary: { passed: 1 } });
  await controller.dispose();
});

it("gives a case that was deleted meanwhile an error", async () => {
  const { evals, store } = await setup(hello(2), { cases: 2 }), read = store.getCase.bind(store);
  vi.spyOn(store, "getCase").mockImplementation(async (id, query) => (id === "c1" ? null : read(id, query)));
  const { id, summary } = await evals.experiments.run({ datasetId: "d" });
  expect(summary).toMatchObject({ passed: 1, errors: 1 });
  expect((await evals.experiments.results(id, { status: "error" })).items).toMatchObject([{ caseId: "c1", case: null, error: { code: "EvalCaseNotFound" } }]);
});

it("turns a result that no store can keep into an error with its tokens", async () => {
  const nul = defineScorer({ id: "nul", score: () => ({ score: 1, reason: "a\u0000b" }) });
  const { evals } = await setup([{ text: "Hi", usage: { inputTokens: 7 } }], { scorers: [nul], scorerIds: ["nul"] });
  expect(await evals.experiments.run({ datasetId: "d" })).toMatchObject({ status: "completed", summary: { errors: 1, usage: { metrics: { inputTokens: { knownTotal: 7 } } } } });
});

it("writes once per result and stores nothing between", async () => {
  const store = new MemoryEvalStore(), { evals } = await setup([call(1), ...hello(1)], { store });
  await evals.cases.update("c0", { toolResults: [{ tool: "refund", anyArguments: true, output: 1 }] });
  const writes = (["createExperiment", "renewExperiment", "claimExperiment", "saveResult", "finishExperiment", "answerCase", "updateCase"] as const).map((name) => vi.spyOn(store, name));
  await evals.experiments.run({ datasetId: "d" });
  expect(writes.map((spy) => spy.mock.calls.length)).toEqual([1, 0, 0, 1, 1, 0, 0]);
});

it("renews the lease while it runs, and stops when another process took the experiment", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const store = new MemoryEvalStore(), { evals } = await setup([{ gate: new Promise(() => { }) }], { store });
    const running = evals.experiments.run({ datasetId: "d" }), settled = expect(running).rejects.toEqual(code("EvalConflict"));
    const [first] = await vi.waitFor(async () => { const { items } = await store.listExperiments({ datasetId: "d" }); expect(items).toHaveLength(1); return items; });
    // A renewal that the database misses is tried again.
    vi.spyOn(store, "renewExperiment").mockRejectedValueOnce(new Error("Timeout"));
    await vi.advanceTimersByTimeAsync(EVAL_LEASE_MS / 3 + 1);
    await vi.advanceTimersByTimeAsync(EVAL_LEASE_MS / 3 + 1);
    const renewed = (await store.getExperiment(first!.id))!;
    expect(renewed).toMatchObject({ status: "running", version: first!.version + 1 });
    vi.setSystemTime(Date.now() + EVAL_LEASE_MS);
    await store.claimExperiment(renewed.id, renewed.version);
    await vi.advanceTimersByTimeAsync(EVAL_LEASE_MS / 3 + 1);
    await settled;
    expect((await store.getExperiment(renewed.id))!.status).toBe("running");
  } finally { vi.useRealTimers(); }
});

it("hides everything from another scope and runs in the dataset's", async () => {
  const { evals } = await setup([call(1), ...hello(1)], { scope: { shop: "a", team: "x" } });
  const mine = { scope: { shop: "a" } }, other = { scope: { shop: "b" } };
  await expect(evals.experiments.start({ datasetId: "d", ...other })).rejects.toEqual(code("EvalDatasetNotFound"));
  const { id, scope } = await evals.experiments.run({ datasetId: "d", ...mine });
  expect(scope).toEqual({ shop: "a", team: "x" });
  const [result] = (await evals.experiments.results(id, mine)).items, answers = [{ tool: "refund", anyArguments: true as const, output: 1 }];
  expect((await evals.experiments.results(id, other)).items).toEqual([]);
  expect(await evals.experiments.get(id, other)).toBeNull();
  await expect(evals.experiments.continue(id, other)).rejects.toEqual(code("EvalExperimentNotFound"));
  await expect(evals.experiments.cancel(id, other)).rejects.toEqual(code("EvalExperimentNotFound"));
  await expect(evals.experiments.answer(id, { resultId: result!.id, answers }, other)).rejects.toEqual(code("EvalResultNotFound"));
  await evals.experiments.answer(id, { resultId: result!.id, answers }, mine);
  await ended(evals, id, "completed");
});

it("checks what it is given", async () => {
  const { evals, agent } = await setup([]);
  await expect(evals.datasets.create({ agentId: "nobody" })).rejects.toEqual(code("InvalidConfiguration"));
  for (const write of [
    () => evals.datasets.create({ agentId: agent.id, scorer: "polite" } as never),
    () => evals.cases.create({ datasetId: "d", input: "" }), () => evals.cases.create({ datasetId: "d", input: [{ role: "user" }] as never }),
    () => evals.cases.create({ datasetId: "d", input: "x", toolResults: [{ tool: "refund", output: 1 } as never] }),
    () => evals.cases.create({ datasetId: "d", input: "x", toolResults: [{ tool: "refund", arguments: {}, output: 1, error: "both" } as never] }),
    () => evals.cases.create({ datasetId: "d", input: "x", expected: { include: ["typo"] } as never }),
    () => evals.cases.update("c0", { input: 5 as never }), () => evals.experiments.answer("e", { resultId: "r", answers: [] }),
  ])
    await expect(write()).rejects.toEqual(code("InvalidData"));
});

it("keeps hold of a run it took over from itself", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    let scoring = 0;
    const store = new MemoryEvalStore(), { evals } = await setup(hello(2), { store, scorers: [defineScorer({ id: "stuck", score: () => { scoring++; return new Promise<number>(() => { }); } })], scorerIds: ["stuck"] });
    const { id } = await evals.experiments.start({ datasetId: "d" });
    await vi.waitFor(() => expect(scoring).toBe(1));
    // The computer slept.
    vi.setSystemTime(Date.now() + EVAL_LEASE_MS + 1);
    await evals.experiments.continue(id);
    await vi.waitFor(() => expect(scoring).toBe(2));
    await vi.advanceTimersByTimeAsync(EVAL_LEASE_MS / 3 + 1);
    await new Promise((done) => setTimeout(done, 20));
    expect(await evals.experiments.cancel(id)).toMatchObject({ status: "cancelled" });
  } finally { vi.useRealTimers(); }
});

it("takes message instances and undefined optional fields", async () => {
  const { evals } = await setup([]), result = { tool: "refund", output: 1, error: undefined };
  const evalCase = await evals.cases.create({ datasetId: "d", input: [new HumanMessage("Hi")], toolResults: [{ ...result, arguments: undefined, anyArguments: true }, { ...result, arguments: { order: 1 } }] } as never);
  expect(evalCase).toMatchObject({ input: [{ role: "user", content: [{ text: "Hi" }] }], toolResults: [{ tool: "refund", anyArguments: true, output: 1 }, { arguments: { order: 1 }, output: 1 }] });
  await expect(evals.cases.create({ datasetId: "d", input: "x", metadata: { when: new Date() } as never })).rejects.toEqual(code("InvalidData"));
  expect((await evals.cases.create({ datasetId: "d", input: "x", toolResults: [{ tool: "refund", anyArguments: true, error: "" }] })).toolResults).toEqual([{ tool: "refund", anyArguments: true, error: "" }]);
});

it("refuses a scorer named twice in a dataset", async () => {
  const { evals } = await setup([]);
  await expect(evals.datasets.update("d", { scorers: ["a", "a"] })).rejects.toEqual(code("InvalidData"));
});

it("keeps an experiment's failure when an answer is refused", async () => {
  const store = new MemoryEvalStore(), { evals } = await setup([call(1)], { cases: 2, store }), read = store.getCase.bind(store);
  const broken = vi.spyOn(store, "getCase").mockImplementation(async (id, query) => { if (id === "c1") throw new Error("Database is gone"); return read(id, query); });
  await expect(evals.experiments.run({ datasetId: "d", concurrency: 1 })).rejects.toThrow("Database is gone");
  broken.mockRestore();
  const [failed] = (await evals.experiments.list({ datasetId: "d" })).items, [result] = (await evals.experiments.results(failed!.id)).items;
  await evals.cases.delete("c0");
  await expect(evals.experiments.answer(failed!.id, { resultId: result!.id, answers: [{ tool: "refund", anyArguments: true, output: 1 }] })).rejects.toEqual(code("EvalCaseNotFound"));
  expect(await evals.experiments.get(failed!.id)).toMatchObject({ status: "failed", error: { message: "Database is gone" } });
});

it("exports the rules a store of one's own needs", () => {
  for (const name of [
    "prepareEvalDataset", "changeEvalDataset", "prepareEvalCase", "changeEvalCase", "answerEvalCase", "prepareEvalExperiment", "claimEvalExperiment", "renewEvalExperiment", "saveEvalResult",
    "finishEvalExperiment", "evalResultId", "evalDatasetNotFound", "evalCaseNotFound", "evalExperimentNotFound", "evalAlreadyExists", "evalDatasetInUse", "evalBinding", "evalAfter", "evalPage",
  ])
    expect((entry as Record<string, unknown>)[name], name).toBeTypeOf("function");
});

it("refuses an answer that another one overtook, and leaves the experiment as it was", async () => {
  const busy = defineScorer({ id: "busy", score: () => { throw new Error("busy"); } }), store = new MemoryEvalStore();
  const { evals, model } = await setup([call(1), { text: "Refunded" }], { scorers: [busy], scorerIds: ["busy"], store });
  const { id } = await evals.experiments.run({ datasetId: "d" }), [result] = (await evals.experiments.results(id)).items;
  const answers = [{ tool: "refund", arguments: { order: 1 }, output: 1 }], read = store.getResult.bind(store);
  let late!: () => void;
  // The second answer read the result while it still waited.
  vi.spyOn(store, "getResult").mockImplementationOnce(async (...args) => {
    const seen = await read(...args);
    await new Promise<void>((resolve) => { late = resolve; });
    return seen;
  });
  const second = evals.experiments.answer(id, { resultId: result!.id, answers });
  await evals.experiments.answer(id, { resultId: result!.id, answers });
  const { summary } = await ended(evals, id, "completed");
  expect(summary.errors).toBe(1);
  late();
  await expect(second).rejects.toEqual(code("EvalConflict"));
  expect(await evals.experiments.get(id)).toMatchObject({ status: "completed" });
  expect((await evals.cases.get("c0"))!.toolResults).toEqual(answers);
  expect(model.calls).toHaveLength(2);
});

it("refuses a scorer id too long for a key", () => {
  expect(() => defineScorer({ id: "x".repeat(201), score: () => 1 })).toThrow(code("InvalidConfiguration"));
});

it("tries other instructions without a change to the agent, also after a pause", async () => {
  const { evals, agent, model } = await setup([{ text: "Own" }, call(1), { text: "Other" }, { text: "Again" }], { more: { instructions: "Help." } });
  const sent = (index: number) => JSON.stringify(model.calls[index]!.instructions);
  const own = await evals.experiments.run({ datasetId: "d" });
  const { id, instructions } = await evals.experiments.run({ datasetId: "d", instructions: "Apologise first." }), [result] = (await evals.experiments.results(id)).items;
  await evals.experiments.answer(id, { resultId: result!.id, answers: [{ tool: "refund", anyArguments: true, output: 1 }] });
  await ended(evals, id, "completed");
  expect(model.calls).toHaveLength(3);
  expect(sent(0)).toContain("Help.");
  for (const index of [1, 2]) {
    expect(sent(index)).toContain("Apologise first.");
    expect(sent(index)).not.toContain("Help.");
  }
  expect(own.instructions).toEqual(agent.getInstructions());
  expect(instructions).toEqual({ sections: [{ id: "default", content: "Apologise first." }] });
  expect(JSON.stringify(agent.getInstructions())).toContain("Help.");
  // The sections of a stored experiment fit as they are.
  await evals.experiments.run({ datasetId: "d", instructions });
  expect(sent(3)).toContain("Apologise first.");
  await expect(evals.experiments.compare(own.id, id)).resolves.toMatchObject({ changed: [], results: { baseline: 1, experiment: 1 } });
});

it("refuses instructions that are none before it stores an experiment", async () => {
  const { evals } = await setup([]);
  for (const instructions of [5, null, {}, { sections: "x" }, { sections: [{ id: "a" }] }, { sections: [{ id: "a", content: "x" }, { id: "a", content: "y" }] }])
    await expect(evals.experiments.start({ datasetId: "d", instructions: instructions as never })).rejects.toEqual(expect.objectContaining({ code: expect.stringMatching(/^Invalid(Data|Configuration)$/) }));
  expect((await evals.experiments.list({ datasetId: "d" })).items).toEqual([]);
});

it("lists the scorers that a dataset may name, without their code", async () => {
  const model = new MockModel([]), scorers = [judge({ id: "polite", model, criteria: "Polite?", min: 0.8 }), defineScorer({ id: "short", score: () => true })];
  const { evals } = await setup([], { scorers });
  expect(await evals.scorers.list()).toEqual([
    { id: "polite", min: 0.8, judge: { model: scorers[0]!.judge!.model, criteria: "Polite?" } },
    { id: "short", min: null, judge: null },
  ]);
  expect(await (await setup([])).evals.scorers.list()).toEqual([]);
});
