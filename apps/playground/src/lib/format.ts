const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const count = new Intl.NumberFormat("en");
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function duration(ms: number | null): string {
  if (ms === null) return "";
  if (ms < SECOND_MS) return `${Math.round(ms)} ms`;
  if (ms < MINUTE_MS) return `${(ms / SECOND_MS).toFixed(1)} s`;
  return `${Math.floor(ms / MINUTE_MS)} min ${Math.round((ms % MINUTE_MS) / SECOND_MS)} s`;
}
export const tokens = (value: number | null): string => value === null ? "" : count.format(value);
export const time = (value: string): string => date.format(new Date(value));
export const json = (value: unknown): string => JSON.stringify(value, null, 2) ?? "";
