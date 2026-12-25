import type { JsonValue } from "@beavory/core";
import { invalidConfiguration } from "./errors.js";

const DEFAULT_MAX_TOKENS = 6000;
const CHARS_PER_TOKEN = 4;
const TRUNCATED_MARKER = "--- TRUNCATED ---";
// Object key that carries the "more keys" note.
const TRUNCATED_KEY = "__truncated__";
// A string must be longer than this to be cut in half and still get smaller.
const MIN_CUT_LENGTH = 2 * (TRUNCATED_MARKER.length + 1) + 1;

export interface TruncateOptions {
  maxTokens?: number;
}

// Mutable view of JsonValue (core's is readonly); only ever applied to our private copy.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type Container = Json[] | { [key: string]: Json };

/**
 * Shrinks a JSON value until its serialization fits the token budget, keeping it valid JSON.
 * Halves every array, then every long string, then every object's keys (with markers saying how much was dropped).
 * The input is never mutated: shrinking works on a copy.
 */
export function truncateResult(value: JsonValue, options: TruncateOptions = {}): JsonValue {
  if (options === null || typeof options !== "object" || Array.isArray(options)) invalidConfiguration("truncateResult options must be an object");
  // A NaN or fractional budget would never be met exactly, and a non-positive one would drain everything.
  const { maxTokens } = options;
  if (maxTokens !== undefined && !(Number.isSafeInteger(maxTokens) && maxTokens > 0)) invalidConfiguration("maxTokens must be a positive safe integer");
  const budget = (options.maxTokens ?? DEFAULT_MAX_TOKENS) * CHARS_PER_TOKEN;
  const root: { v: Json } = { v: JSON.parse(JSON.stringify(value)) as Json };
  // Items or keys dropped so far, per container; the marker is the last element or the TRUNCATED_KEY entry.
  const dropped = new Map<Container, number>();

  while (JSON.stringify(root.v).length > budget) {
    // Every pass halves all shrinkable arrays (then all long strings, then all objects),
    // so the number of passes is logarithmic in the size of the value.
    const arrays: Json[][] = [];
    const objects: Array<{ [key: string]: Json }> = [];
    const slots: Array<{ holder: Container | typeof root; key: string | number }> = [];
    const realItems = (a: Json[]) => a.length - (dropped.has(a) ? 1 : 0);
    const realKeys = (o: object) => Object.keys(o).filter((k) => k !== TRUNCATED_KEY || !dropped.has(o as Container));

    const stack: Json[] = [root.v];
    const holders: Array<Container | typeof root> = [root];
    const keys: Array<string | number> = ["v"];
    // Iterative walk: deeply nested values must not overflow the stack.
    while (stack.length > 0) {
      const node = stack.pop() as Json;
      const holder = holders.pop() as Container | typeof root;
      const key = keys.pop() as string | number;
      if (typeof node === "string") {
        if (node.length >= MIN_CUT_LENGTH) slots.push({ holder, key });
      } else if (Array.isArray(node)) {
        if (realItems(node) >= 2) arrays.push(node);
        node.forEach((item, i) => {
          stack.push(item);
          holders.push(node);
          keys.push(i);
        });
      } else if (node !== null && typeof node === "object") {
        const ks = realKeys(node);
        if (ks.length >= 2) objects.push(node);
        for (const k of Object.keys(node)) {
          stack.push(node[k] as Json);
          holders.push(node);
          keys.push(k);
        }
      }
    }

    if (arrays.length > 0) {
      for (const array of arrays) {
        const had = dropped.get(array) ?? 0;
        if (dropped.has(array)) array.pop();
        const cut = Math.floor(array.length / 2);
        const total = had + array.length - cut;
        array.length = cut;
        array.push(`${TRUNCATED_MARKER} ${total} more items`);
        dropped.set(array, total);
      }
    } else if (slots.length > 0) {
      for (const { holder, key } of slots) {
        const h = holder as Record<string | number, Json>;
        const text = h[key] as string;
        let cut = Math.floor(text.length / 2);
        // Do not keep the first half of a surrogate pair: a lone surrogate is not storable text.
        if (/[\uD800-\uDBFF]/.test(text[cut - 1]!)) cut--;
        h[key] = `${text.slice(0, cut)}${TRUNCATED_MARKER}`;
      }
    } else if (objects.length > 0) {
      for (const object of objects) {
        const ks = realKeys(object);
        const cut = Math.floor(ks.length / 2);
        const total = (dropped.get(object) ?? 0) + ks.length - cut;
        for (const k of ks.slice(cut)) delete object[k];
        object[TRUNCATED_KEY] = `${TRUNCATED_MARKER} ${total} more keys`;
        dropped.set(object, total);
      }
    } else {
      return TRUNCATED_MARKER;
    }
  }
  return root.v as JsonValue;
}
