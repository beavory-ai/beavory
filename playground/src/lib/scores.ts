import type { EvalScoreDayData } from "@beavory/client";

const DAY_MS = 86_400_000;
export interface ScoreRow { scorer: string | null; average: number | null; count: number; failed: number; errors: number; days: { day: string; average: number | null; count: number }[] }

/** The last days in UTC, by which the server counts, the oldest first. */
export const lastDays = (count: number, now = Date.now()): string[] => Array.from({ length: count }, (_, index) => new Date(now - (count - 1 - index) * DAY_MS).toISOString().slice(0, 10));

/** One row for each scorer, and one for users' feedback at the end. */
export function scoreRows(scores: readonly EvalScoreDayData[], days: readonly string[]): ScoreRow[] {
  return [...new Set(scores.map(({ scorer }) => scorer))].sort((a, b) => a === null ? 1 : b === null ? -1 : a.localeCompare(b)).map(scorer => {
    const own = scores.filter(score => score.scorer === scorer), sum = (of: (score: EvalScoreDayData) => number) => own.reduce((total, score) => total + of(score), 0), count = sum(score => score.count);
    return {
      scorer, count, failed: sum(score => score.failed), errors: sum(score => score.errors), average: count ? sum(score => (score.average ?? 0) * score.count) / count : null,
      days: days.map(day => { const found = own.find(score => score.day === day); return { day, average: found?.average ?? null, count: found?.count ?? 0 }; }),
    };
  });
}
