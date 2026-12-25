import type { JsonValue } from "@beavory/core";
import { describe, expect, it } from "vitest";
import { truncateResult } from "../src/truncate.js";

const MARKER = "--- TRUNCATED ---";
const size = (value: JsonValue) => JSON.stringify(value).length;

describe("truncateResult", () => {
  it("returns small values unchanged", () => {
    const input = { a: [1, 2] };
    expect(truncateResult(input)).toEqual({ a: [1, 2] });
  });

  it("shrinks a long array to the budget with a marker", () => {
    const input = Array.from({ length: 10_000 }, (_, i) => ({ i }));
    const out = truncateResult(input, { maxTokens: 100 });
    expect(Array.isArray(out)).toBe(true);
    expect(size(out)).toBeLessThanOrEqual(400);
    const note = (out as JsonValue[]).find((item) => typeof item === "string" && item.includes(MARKER));
    expect(note).toMatch(/\d+ more items/);
    expect(input).toHaveLength(10_000);
  });

  it("shrinks long strings and nested values", () => {
    const input = { text: "x".repeat(50_000), nested: { list: Array(5_000).fill("y") } };
    const out = truncateResult(input, { maxTokens: 200 }) as Record<string, JsonValue>;
    expect(size(out)).toBeLessThanOrEqual(800);
    expect(Object.keys(out)).toEqual(expect.arrayContaining(["text", "nested"]));
    expect(JSON.stringify(out)).toContain(MARKER);
    expect(input.text).toHaveLength(50_000);
  });

  it("never cuts a string between the halves of a surrogate pair", () => {
    for (let length = 50; length < 100; length++) {
      const out = truncateResult({ text: "😀".repeat(length) }, { maxTokens: 25 }) as Record<string, string>;
      expect(out.text!.isWellFormed()).toBe(true);
      expect(out.text).toContain(MARKER);
    }
  });

  it("drops object keys with a marker entry", () => {
    const input = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`k${i}`, i]));
    const out = truncateResult(input, { maxTokens: 100 });
    expect(size(out)).toBeLessThanOrEqual(400);
    expect(JSON.stringify(out)).toContain(MARKER);
  });

  it("always returns valid JSON and terminates on awkward input", () => {
    let deep: JsonValue = "leaf";
    for (let i = 0; i < 500; i += 1) deep = { d: deep };
    const inputs: JsonValue[] = [
      Array.from({ length: 10_000 }, (_, i) => ({ i })),
      { text: "x".repeat(50_000), nested: { list: Array(5_000).fill("y") } },
      "z".repeat(1_000_000),
      deep,
    ];
    for (const input of inputs) {
      const out = truncateResult(input, { maxTokens: 50 });
      expect(JSON.parse(JSON.stringify(out))).toEqual(out);
      expect(size(out)).toBeLessThanOrEqual(200);
    }
  });

  it("rejects options that are not an object or a maxTokens that is not a positive integer", () => {
    const invalid = expect.objectContaining({ code: "InvalidConfiguration", message: "maxTokens must be a positive safe integer" });
    for (const maxTokens of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY, 2 ** 53])
      expect(() => truncateResult({ a: 1 }, { maxTokens })).toThrow(invalid);
    for (const options of [null, [], "x"])
      expect(() => truncateResult({ a: 1 }, options as never)).toThrow(expect.objectContaining({
        code: "InvalidConfiguration",
        message: "truncateResult options must be an object",
      }));
    expect(truncateResult({ a: 1 }, { maxTokens: 2 })).toEqual({ a: 1 });
  });

  it("truncates wide values quickly", () => {
    const inputs: JsonValue[] = [
      Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`k${i}`, "x".repeat(100)])),
      Array.from({ length: 10_000 }, (_, i) => ({ id: i, text: "y".repeat(100) })),
    ];
    for (const input of inputs) {
      const start = performance.now();
      const out = truncateResult(input, { maxTokens: 100 });
      expect(performance.now() - start).toBeLessThan(1_000);
      expect(size(out)).toBeLessThanOrEqual(400);
      expect(JSON.stringify(out)).toContain(MARKER);
    }
  });
});
