import { Agent, createTool, type Tool } from "@beavory/core";
import { MockModel, type MockModelScript } from "@beavory/core/testing";
import { expect, it } from "vitest";
import { z } from "zod";
import { signFlipPValue } from "../src/compare.js";
import { defineScorer, Evals, judge, type Scorer } from "../src/index.js";
import { MemoryEvalStore } from "../src/memory-store.js";

let ids = 0;
const code = (value: string) => expect.objectContaining({ code: value });
const texts = (...all: string[]) => all.map((text): MockModelScript => ({ text }));
const times = <T>(count: number, value: T): T[] => Array.from({ length: count }, () => value);
const refund: MockModelScript = { toolCalls: [{ name: "refund", input: { order: 1 } }] };
/** A dataset "d" whose cases "c00", "c01"… expect "ok", run one after the other in that order. */
async function setup(scripts: MockModelScript[], { cases = 1, scorers = [], expected = { includes: ["ok"] } as object }: { cases?: number; scorers?: Scorer[]; expected?: object } = {}) {
  const tool = createTool({ name: "refund", description: "Refund", inputSchema: z.object({ order: z.number() }), execute: () => 1 }) as unknown as Tool;
  const agent = new Agent({ id: `compared-${++ids}`, model: new MockModel(scripts), tools: { refund: tool } }) as Agent<any, any, any>;
  const store = new MemoryEvalStore(), evals = new Evals({ storage: { evals: async () => store }, agents: [agent], scorers });
  await evals.datasets.create({ id: "d", agentId: agent.id, scorers: scorers.map(({ id }) => id) });
  const names = Array.from({ length: cases }, (_, index) => `c${String(index).padStart(2, "0")}`);
  for (const id of names) await evals.cases.create({ id, datasetId: "d", input: id, expected });
  const run = async (repeat = 1, by = evals) => (await by.experiments.run({ datasetId: "d", concurrency: 1, repeat })).id;
  return { evals, store, agent, run, names };
}
/** Scores the text itself as a number. */
const number = (min?: number) => defineScorer({ id: "number", ...(min === undefined ? {} : { min }), score: ({ text }) => (text === "none" ? null : Number(text)) });

it("gives the chance of a difference at least as large without a real change", () => {
  expect(signFlipPValue([])).toBe(1);
  expect(signFlipPValue([0, 0])).toBe(1);
  expect(signFlipPValue([1, 1, 1])).toBe(0.25);
  expect(signFlipPValue(times(5, 1))).toBe(0.0625);
  expect(signFlipPValue(times(6, 1))).toBe(0.03125);
  expect(signFlipPValue([0, ...times(6, -1)])).toBe(0.03125);
  expect(signFlipPValue([1, -1])).toBe(1);
  // Equal but for rounding.
  expect(signFlipPValue([0.1 + 0.2 - 0.3])).toBe(1);
  expect(signFlipPValue(times(6, 0.1))).toBe(0.03125);
  const many = times(17, 1);
  expect(signFlipPValue(many)).toBeLessThan(0.001);
  expect(signFlipPValue(many)).toBe(signFlipPValue(many));
  expect(signFlipPValue([...times(10, 1), ...times(10, -1)])).toBeGreaterThan(0.9);
  // Many cases take fewer flips.
  expect(signFlipPValue(times(5000, 1))).toBeLessThan(0.001);
  expect(signFlipPValue([...times(2500, 1), ...times(2500, -1)])).toBeGreaterThan(0.9);
});

it("calls 3 worse cases of 20 unclear, and lists them", async () => {
  const { evals, run, names } = await setup([...texts(...times(20, "ok")), ...texts(...times(3, "bad"), ...times(17, "ok"))], { cases: 20 });
  const baselineId = await run(), experimentId = await run();
  const comparison = await evals.experiments.compare(baselineId, experimentId);
  expect(comparison).toMatchObject({
    baselineId, experimentId, criteria: [{ criterion: "passed", baseline: 1, experiment: 0.85, verdict: "unclear" }],
    worse: names.slice(0, 3), changed: [], added: [], removed: [], unfinished: [], results: { baseline: 20, experiment: 20 },
  });
  expect(comparison.cases).toHaveLength(20);
});

it("says worse and better when it is more than chance", async () => {
  const { evals, run } = await setup([...texts(...times(6, "ok")), ...texts(...times(6, "bad"))], { cases: 6 });
  const good = await run(), bad = await run();
  expect((await evals.experiments.compare(good, bad)).criteria).toEqual([{ criterion: "passed", baseline: 1, experiment: 0, verdict: "worse" }]);
  const back = await evals.experiments.compare(bad, good);
  expect([back.criteria[0]!.verdict, back.worse]).toEqual(["better", []]);
});

it("shows average, lowest and highest over the repetitions, for scorers too", async () => {
  const { evals, run } = await setup(texts("0.2", "0.4", "none", "1", "0.8"), { scorers: [number()], expected: {} });
  const comparison = await evals.experiments.compare(await run(3), await run(2));
  expect(comparison.criteria.map(({ criterion, verdict }) => [criterion, verdict])).toEqual([["passed", "unclear"], ["number", "unclear"]]);
  expect(comparison.cases).toEqual([{
    caseId: "c00", toolResultsDiffer: false, criteria: [
      { criterion: "passed", baseline: { average: 1, lowest: 1, highest: 1, count: 3 }, experiment: { average: 1, lowest: 1, highest: 1, count: 2 } },
      { criterion: "number", baseline: { average: expect.closeTo(0.3), lowest: 0.2, highest: 0.4, count: 2 }, experiment: { average: 0.9, lowest: 0.8, highest: 1, count: 2 } },
    ],
  }]);
});

it("leaves out waiting and error results, and lists a case that has nothing else", async () => {
  const { evals, run } = await setup([...texts("ok", "ok", "ok"), refund, { error: new Error("Rate limited") }, { text: "ok", usage: { inputTokens: 5 } }], { cases: 3 });
  const baseline = await run(), comparison = await evals.experiments.compare(baseline, await run());
  expect(comparison).toMatchObject({ unfinished: ["c00", "c01"], cases: [{ caseId: "c02" }], worse: [], results: { baseline: 1, experiment: 1 } });
  expect(comparison.usage.experiment.metrics.inputTokens!.knownTotal).toBe(5);
});

it("lists a case of which some repetitions broke, and compares the others", async () => {
  const { evals, run } = await setup([...texts("ok", "ok", "ok"), { error: new Error("Rate limited") }, { text: "ok" }, { error: new Error("Rate limited") }]);
  expect(await evals.experiments.compare(await run(3), await run(3))).toMatchObject({ unfinished: ["c00"], cases: [{ caseId: "c00" }], results: { baseline: 3, experiment: 1 } });
});

it("lists changed, added and removed cases and compares the others", async () => {
  const { evals, run } = await setup(texts(...times(8, "ok")), { cases: 4 });
  const baseline = await run();
  await evals.cases.update("c00", { input: "Another question" });
  await evals.cases.update("c01", { metadata: { note: "not a change" } });
  await evals.cases.delete("c02");
  await evals.cases.create({ id: "c04", datasetId: "d", input: "new" });
  expect(await evals.experiments.compare(baseline, await run())).toMatchObject({ changed: ["c00"], removed: ["c02"], added: ["c04"], cases: [{ caseId: "c01" }, { caseId: "c03" }] });
});

it("marks a case whose saved result for an equal call differs, not one that only got more", async () => {
  const { evals, run } = await setup(texts(...times(4, "ok")), { cases: 2 }), first = { tool: "refund", arguments: { order: 1 }, output: 1 }, other = { ...first, arguments: { order: 2 } };
  for (const id of ["c00", "c01"]) await evals.cases.update(id, { toolResults: [first] });
  const baseline = await run();
  await evals.cases.update("c00", { toolResults: [{ ...first, output: 2 }] });
  await evals.cases.update("c01", { toolResults: [first, other] });
  expect((await evals.experiments.compare(baseline, await run())).cases).toMatchObject([{ caseId: "c00", toolResultsDiffer: true }, { caseId: "c01", toolResultsDiffer: false }]);
});

it("gives no verdict where a judge or a min changed", async () => {
  const polite = (criteria: string) => judge({ id: "polite", model: new MockModel(times(6, { text: '{"reason":"r","score":1}' })), criteria });
  const { evals, store, agent, run } = await setup(texts(...times(18, "1")), { cases: 6, scorers: [polite("Polite"), number()], expected: {} });
  const baseline = await run(), verdicts = async (scorers: Scorer[]) => {
    const other = new Evals({ storage: { evals: async () => store }, agents: [agent], scorers });
    return Object.fromEntries((await evals.experiments.compare(baseline, await run(1, other))).criteria.map(({ criterion, verdict }) => [criterion, verdict]));
  };
  expect(await verdicts([polite("Very polite"), number()])).toEqual({ passed: null, polite: null, number: "unclear" });
  expect(await verdicts([polite("Polite"), number(0.5)])).toEqual({ passed: null, polite: "unclear", number: null });
});

it("refuses experiments of two datasets and hides those of another scope", async () => {
  const { evals, agent, run } = await setup(texts("ok", "ok"));
  const id = await run();
  await evals.datasets.create({ id: "other", agentId: agent.id });
  await evals.cases.create({ datasetId: "other", input: "x" });
  const other = await evals.experiments.run({ datasetId: "other" });
  await expect(evals.experiments.compare(id, other.id)).rejects.toEqual(code("InvalidConfiguration"));
  await expect(evals.experiments.compare(id, "missing")).rejects.toEqual(code("EvalExperimentNotFound"));
  await expect(evals.experiments.compare(id, id, { scope: { shop: "b" } })).rejects.toEqual(code("EvalExperimentNotFound"));
});
