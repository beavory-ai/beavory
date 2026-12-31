import { expect, it } from "vitest";
import { lastDays, scoreRows } from "../src/lib/scores";

const NOW = Date.parse("2026-12-30T00:30:00.000Z");
const day = (day: string, scorer: string | null, count: number, average: number | null, failed = 0, errors = 0) => ({ day, scorer, count, average, failed, errors });

it("counts days in UTC, as the server does", () => {
  expect(lastDays(3, NOW)).toEqual(["2026-12-28", "2026-12-29", "2026-12-30"]);
});
it("weighs the average of a day by its scores, keeps empty days, and puts feedback last", () => {
  const days = lastDays(3, NOW);
  const rows = scoreRows([day("2026-12-28", null, 1, 0, 1), day("2026-12-28", "polite", 9, 1), day("2026-12-30", "polite", 1, 0, 1, 2)], days);
  expect(rows.map(({ scorer, average, count, failed, errors }) => ({ scorer, average, count, failed, errors }))).toEqual([{ scorer: "polite", average: 0.9, count: 10, failed: 1, errors: 2 }, { scorer: null, average: 0, count: 1, failed: 1, errors: 0 }]);
  expect(rows[0]!.days).toEqual([{ day: days[0], average: 1, count: 9 }, { day: days[1], average: null, count: 0 }, { day: days[2], average: 0, count: 1 }]);
});
it("has no average when every score broke", () => {
  expect(scoreRows([day("2026-12-30", "polite", 0, null, 0, 3)], lastDays(1, NOW))[0]).toMatchObject({ average: null, count: 0, errors: 3 });
});
