import { describe, expect, it } from "vitest";
import { parsePartialJson } from "../../src/helpers/partial-json.js";

const DOCUMENT = JSON.stringify({
  title: 'He said "hi" \u00e9',
  items: [1, -2.5e3, true, null, { nested: ["a", "b\n"] }],
  flag: false,
  deep: { a: { b: { c: [] } } },
});

describe("parsePartialJson", () => {
  it.each([
    ['{"a": "he', { a: "he" }],
    ['{"a": 1, "b": [1, 2', { a: 1, b: [1, 2] }],
    ['{"a": {"b": tr', { a: {} }],
    ['{"a": 1, "b', { a: 1 }],
    ['{"a": 1,', { a: 1 }],
    ['{"a":', {}],
    ['["x", "y', ["x", "y"]],
    ['{"s": "a \\"q', { s: 'a "q' }],
    ['{"s": "\\u00', { s: "" }],
    ['  {"n": -', {}],
    ['{"n": 1e', {}],
    ['{"n": 1e999', {}],
    ['{"n": 12.5}', { n: 12.5 }],
    ['{"__proto__": 1}', JSON.parse('{"__proto__": 1}')],
    [DOCUMENT, JSON.parse(DOCUMENT)],
  ])("parses %j", (text, expected) => {
    expect(parsePartialJson(text)).toEqual(expected);
  });

  it.each(["", 'Sure! {"a":1}', '```json\n{"a"', "42"])(
    "returns undefined for %j",
    (text) => {
      expect(parsePartialJson(text)).toBeUndefined();
    },
  );

  it("never throws on any prefix and ends at the full document", () => {
    const step = Math.ceil(DOCUMENT.length / 200);
    for (let end = 0; end < DOCUMENT.length; end += step)
      expect(() => parsePartialJson(DOCUMENT.slice(0, end))).not.toThrow();
    expect(parsePartialJson(DOCUMENT)).toEqual(JSON.parse(DOCUMENT));
  });

  it.each(["[".repeat(100_000), '{"a":'.repeat(100_000)])(
    "does not throw on extreme nesting",
    (text) => {
      expect(() => parsePartialJson(text)).not.toThrow();
    },
  );
});
