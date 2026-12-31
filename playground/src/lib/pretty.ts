import { json, visible } from "./format";

/** A number this long may lose digits when it is read, so its text is left alone. */
const LONG_NUMBER = /\d{16}/;

/** Tools often answer JSON as text: what it holds, or the text itself. */
export function dataOf(value: unknown): unknown {
  if (typeof value !== "string" || !/^\s*[[{]/.test(value) || LONG_NUMBER.test(value)) return value;
  try { return JSON.parse(value); } catch { return value; }
}

/** Data in one line, for a table: `title: Wireless mice, words: 200`. */
export const lineOf = (value: unknown): string => typeof value === "object" && value !== null && !Array.isArray(value)
  ? Object.entries(value).map(([name, item]) => `${visible(name)}: ${short(item)}`).join(", ") : short(value);
const short = (value: unknown): string => typeof value === "string" ? visible(value) : json(value, 0);
