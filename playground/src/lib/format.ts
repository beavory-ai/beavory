const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const count = new Intl.NumberFormat("en");
const hours = new Intl.DateTimeFormat("en", { timeStyle: "medium" });
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function duration(ms: number | null): string {
  if (ms === null) return "";
  if (ms < SECOND_MS) return `${Math.round(ms)} ms`;
  if (ms < MINUTE_MS) return `${(ms / SECOND_MS).toFixed(1)} s`;
  return `${Math.floor(ms / MINUTE_MS)} min ${Math.round((ms % MINUTE_MS) / SECOND_MS)} s`;
}
export const tokens = (value: number | null): string => value === null ? "" : count.format(value);
export const time = (value: string): string => date.format(new Date(value));
export const clock = (value: string): string => hours.format(new Date(value));
/** Characters nobody sees, or that turn the text after them around: they could make an argument look like another one. */
const HIDDEN = /[\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
export const visible = (text: string): string => text.replace(HIDDEN, char => "\\u" + char.charCodeAt(0).toString(16));
/** Still the same JSON, with hidden characters written out. */
export const json = (value: unknown, indent = 2): string => visible(JSON.stringify(value, null, indent) ?? "");
