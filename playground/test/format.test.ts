import { expect, it } from "vitest";
import { json } from "../src/lib/format";

it("writes out characters that would hide or turn around a part of an argument", () => {
  const value = { to: "a\u202egpj.exe\u200b" };
  expect(json(value, 0)).toBe('{"to":"a\\u202egpj.exe\\u200b"}');
  expect(JSON.parse(json(value))).toEqual(value);
});
