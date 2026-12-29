import { expect, it } from "vitest";
import { z } from "zod";
import type { JsonObject } from "@beavory/client";
import { describeForm, readForm } from "../src/lib/json-form";

const describe = (schema: z.ZodType) => describeForm(z.toJSONSchema(schema) as JsonObject);

it("asks a boolean as a confirmation", () => {
  const form = describe(z.boolean());
  expect(form).toEqual({ kind: "confirm" });
  expect(readForm(form, { value: false })).toBe(false);
  expect(readForm(form, { value: true })).toBe(true);
});

it("makes a field of each plain property", () => {
  expect(describe(z.object({
    name: z.string().describe("Your name"), age: z.int().optional(), price: z.number(), ok: z.boolean(), size: z.enum(["s", "m"]), kind: z.literal("a").optional(),
  }))).toEqual({
    kind: "fields", fields: [
      { path: "name", label: "name", description: "Your name", required: true, kind: "text" },
      { path: "age", label: "age", required: false, kind: "number" },
      { path: "price", label: "price", required: true, kind: "number" },
      { path: "ok", label: "ok", required: true, kind: "boolean" },
      { path: "size", label: "size", required: true, kind: "choice", options: ["s", "m"] },
      { path: "kind", label: "kind", required: false, kind: "choice", options: ["a"] },
    ],
  });
});

it("takes JSON for everything else", () => {
  for (const schema of [
    {}, { type: "string" }, { $ref: "#/$defs/a" }, { anyOf: [{ type: "string" }, { type: "null" }] },
    { type: "object", properties: { a: { type: "object" } } }, { type: "object", properties: { a: { type: "array", items: {} } } },
    { type: "object", properties: { a: { type: "string", anyOf: [{ minLength: 1 }] } } },
    { type: "object" }, { type: "object", properties: { a: { type: "string" } }, additionalProperties: { type: "number" } },
  ]) expect(describeForm(schema as JsonObject), JSON.stringify(schema)).toEqual({ kind: "json" });
  expect(readForm({ kind: "json" }, { value: ' {"a":[1]} ' })).toEqual({ a: [1] });
  expect(() => readForm({ kind: "json" }, { value: "{" })).toThrow("JSON");
});

it("leaves out unset optional fields, and keeps false and 0", () => {
  const form = describe(z.object({
    note: z.string().optional(), name: z.string(), count: z.number().optional(), other: z.number().optional(), ok: z.boolean().optional(), size: z.enum(["s"]).optional(),
  }));
  expect(readForm(form, { count: "0", ok: false, other: "", note: "" })).toEqual({ name: "", count: 0, ok: false });
  expect(readForm(form, { name: "x", size: "s" })).toEqual({ name: "x", size: "s" });
  expect(() => readForm(form, { count: "1x" })).toThrow("count");
});

it("never answers a required choice for the user", () => {
  for (const type of [z.boolean(), z.number(), z.enum(["s"])]) expect(() => readForm(describe(z.object({ agree: type })), {})).toThrow("agree is required");
  expect(readForm(describe(z.object({ agree: z.boolean() })), { agree: false })).toEqual({ agree: false });
});
