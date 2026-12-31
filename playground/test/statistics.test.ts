import { expect, it } from "vitest";
import { axisTop, bucketsOf, bucketStarts, totalsOf } from "../src/lib/statistics";

const NOW = new Date(2026, 11, 29, 14, 20).getTime();
const at = (...date: [number, number, number, number?, number?]) => new Date(...date).toISOString();

it("counts runs in the day or hour they started, where the user is", () => {
  const days = bucketStarts("Last 7 days", NOW);
  expect([days.length, days[0], days[6]]).toEqual([7, new Date(2026, 11, 23).getTime(), new Date(2026, 11, 29).getTime()]);
  const counted = bucketsOf([
    { startedAt: at(2026, 11, 29), status: "completed" }, { startedAt: at(2026, 11, 28, 23, 59), status: "failed" },
    { startedAt: at(2026, 11, 28, 1), status: "cut off" }, { startedAt: at(2026, 11, 22, 23), status: "failed" },
  ], days);
  expect(counted.slice(-2).map(({ runs, failed }) => [runs, failed])).toEqual([[2, 2], [1, 0]]);
  expect(counted.reduce((sum, { runs }) => sum + runs, 0)).toBe(3);
  const hours = bucketStarts("Last 24 hours", NOW);
  expect([hours.length, hours[23]]).toEqual([24, new Date(2026, 11, 29, 14).getTime()]);
});

it("takes the median of completed runs, and does not call unknown tokens zero", () => {
  const run = (status: string, durationMs: number | null, tokens: number | null) => ({ status, durationMs, tokens });
  expect(totalsOf([run("completed", 10, 5), run("completed", 30, null), run("failed", 9_000, 7), run("running", null, null)])).toEqual({ runs: 4, failed: 1, medianMs: 20, tokens: 12 });
  expect(totalsOf([run("completed", 10, null)])).toMatchObject({ medianMs: 10, tokens: null });
  expect(totalsOf([])).toEqual({ runs: 0, failed: 0, medianMs: null, tokens: null });
});

it("ends an axis at a round number", () => {
  expect([0, 1, 3, 5, 11, 41, 100, 401].map(axisTop)).toEqual([2, 2, 4, 10, 20, 100, 100, 1000]);
});
