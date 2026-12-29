import { expect, it } from "vitest";
import { defineScorer, type ScoreValue } from "../src/scorer.js";
import { INPUT } from "./scorer-input.js";

const { signal } = new AbortController();
const run = async (value: ScoreValue, min?: number) => (await defineScorer({ id: "own", min, score: () => value }).run(INPUT, signal)).score;

it("takes a number, a boolean, either with a reason, and null for not applicable", async () => {
  expect(await run(0.5)).toEqual({ scorer: "own", score: 0.5, passed: null, reason: null });
  expect(await run(true)).toEqual({ scorer: "own", score: 1, passed: true, reason: null });
  expect(await run(false)).toEqual({ scorer: "own", score: 0, passed: false, reason: null });
  expect(await run({ score: false, reason: "No order id" })).toEqual({ scorer: "own", score: 0, passed: false, reason: "No order id" });
  expect(await run({ score: 0.2, reason: "Rude" })).toEqual({ scorer: "own", score: 0.2, passed: null, reason: "Rude" });
  expect(await run(null)).toBeNull();
});

it("passes a score at min and fails one below it", async () => {
  expect([await run(0.7, 0.7), await run(0.69, 0.7), await run(0, 0)].map((score) => score!.passed)).toEqual([true, false, true]);
});

it.each([1.2, -0.1, Number.NaN, "1", undefined, {}, { score: 1, reason: 5 }])("rejects the score %j with the scorer's id", async (value) => {
  await expect(run(value as ScoreValue)).rejects.toMatchObject({ code: "InvalidData", message: expect.stringContaining("own") });
});

it("gives an own scorer the result and the signal, and keeps its error", async () => {
  const seen: unknown[] = [];
  const scorer = defineScorer({ id: "own", score: async (input, context) => { seen.push(input, context.signal); return true; } });
  await scorer.run(INPUT, signal);
  expect(seen).toEqual([INPUT, signal]);
  expect(scorer).toMatchObject({ id: "own", min: null, judge: null });
  await expect(defineScorer({ id: "own", score: () => { throw new Error("boom"); } }).run(INPUT, signal)).rejects.toThrow("boom");
});

it.each([{ id: "" }, { id: "a", min: 2 }, { id: "a", min: Number.NaN }, { id: "a", score: "x" }])("refuses the definition %j", (options) => {
  expect(() => defineScorer({ score: () => 1, ...options } as never)).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
