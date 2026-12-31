import type { Row } from "./run-list";
import { CUT_OFF } from "./runs";

/** Days start at midnight, hours at the full hour, where the user is. */
export const SPANS = { "Last 24 hours": { unit: "hour", count: 24 }, "Last 7 days": { unit: "day", count: 7 }, "Last 30 days": { unit: "day", count: 30 } } as const;
export type Span = keyof typeof SPANS;
export interface Bucket { start: number; runs: number; failed: number }
export interface Totals { runs: number; failed: number; /** Of the runs that completed. */ medianMs: number | null; tokens: number | null }

const FAILED: ReadonlySet<string> = new Set(["failed", CUT_OFF]);
export const isFailed = ({ status }: Pick<Row, "status">): boolean => FAILED.has(status);

/** When each bucket starts, the oldest first. */
export function bucketStarts(span: Span, now = Date.now()): number[] {
  const { unit, count } = SPANS[span];
  return Array.from({ length: count }, (_, index) => {
    const start = new Date(now), back = count - 1 - index;
    if (unit === "hour") { start.setMinutes(0, 0, 0); return start.getTime() - back * 3_600_000; }
    start.setHours(0, 0, 0, 0);
    // Not a number of milliseconds: a day may have 23 or 25 hours.
    start.setDate(start.getDate() - back);
    return start.getTime();
  });
}

export function bucketsOf(rows: readonly Pick<Row, "startedAt" | "status">[], starts: readonly number[]): Bucket[] {
  const buckets = starts.map(start => ({ start, runs: 0, failed: 0 }));
  for (const row of rows) {
    const bucket = buckets.findLast(({ start }) => start <= Date.parse(row.startedAt));
    if (!bucket) continue;
    bucket.runs++;
    if (isFailed(row)) bucket.failed++;
  }
  return buckets;
}

export function totalsOf(rows: readonly Pick<Row, "status" | "durationMs" | "tokens">[]): Totals {
  const times = rows.flatMap(({ status, durationMs }) => status === "completed" && durationMs !== null ? [durationMs] : []).sort((a, b) => a - b), middle = times.length >> 1;
  const known = rows.flatMap(({ tokens }) => tokens === null ? [] : [tokens]);
  return {
    runs: rows.length, failed: rows.filter(isFailed).length,
    medianMs: times.length === 0 ? null : times.length % 2 ? times[middle]! : (times[middle - 1]! + times[middle]!) / 2,
    tokens: known.length ? known.reduce((sum, value) => sum + value, 0) : null,
  };
}

/** The top of an axis: a round number that can be halved. */
export function axisTop(highest: number): number {
  for (let power = 1; ; power *= 10) for (const step of [2, 4, 10]) if (step * power >= highest) return step * power;
}
