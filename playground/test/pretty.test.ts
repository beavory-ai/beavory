import { expect, it } from "vitest";
import { visible } from "../src/lib/format";
import { dataOf, lineOf } from "../src/lib/pretty";

it("reads a text that holds JSON as its data, and any other text as it is", () => {
  expect(dataOf('{"order":"7","items":[1]}')).toEqual({ order: "7", items: [1] });
  expect(dataOf(' [1, "2"]\n')).toEqual([1, "2"]);
  // A number in a text stays a text, or "007" would become 7.
  for (const text of ["007", "true", "{ not json", "[draft] Hello", ""]) expect(dataOf(text)).toBe(text);
  // What JSON.parse would round is not shown as another number.
  expect(dataOf('{"id":12345678901234567890}')).toBe('{"id":12345678901234567890}');
  expect(dataOf(null)).toBe(null);
});

it("writes out characters that nobody sees", () => {
  expect(visible("a\u202eb\nc")).toBe("a\\u202eb\nc");
});

it("tells data in one line", () => {
  expect(lineOf({ title: "Wireless mice", words: 200, tags: ["a"], note: null })).toBe('title: Wireless mice, words: 200, tags: ["a"], note: null');
  expect(["Hello", [1], null].map(lineOf)).toEqual(["Hello", "[1]", "null"]);
});
