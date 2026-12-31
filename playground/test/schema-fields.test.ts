import { expect, it } from "vitest";
import { schemaFields } from "../src/lib/schema-fields";

it("lists the fields of a schema, nested ones by their path", () => {
  expect(schemaFields({
    type: "object", required: ["order", "items"],
    properties: {
      order: { type: "string", description: "Its number" },
      size: { enum: ["S", "M"] },
      items: { type: "array", items: { type: "object", required: ["id"], properties: { id: { type: "integer" } } } },
      tags: { type: "array", items: { type: "string" } },
      note: { anyOf: [{ type: "string" }, { type: "null" }] },
      any: {}, next: { $ref: "#/$defs/node" }, kind: { const: "refund" }, both: { type: ["string", "number"] },
    },
  })).toEqual([
    { path: "order", type: "string", required: true, description: "Its number" },
    { path: "size", type: '"S" | "M"', required: false },
    { path: "items", type: "object[]", required: true },
    { path: "items[].id", type: "integer", required: true },
    { path: "tags", type: "string[]", required: false },
    { path: "note", type: "string | null", required: false },
    { path: "any", type: "any", required: false },
    { path: "next", type: "node", required: false },
    { path: "kind", type: '"refund"', required: false },
    { path: "both", type: "string | number", required: false },
  ]);
});
it("describes a schema that is no object by its type, and an empty object as no fields", () => {
  expect(schemaFields({ type: "string", description: "The answer" })).toEqual([{ path: "", type: "string", required: true, description: "The answer" }]);
  expect(schemaFields({ type: "array", items: { type: "object", properties: { id: { type: "string" } } } }))
    .toEqual([{ path: "", type: "object[]", required: true }, { path: "[].id", type: "string", required: false }]);
  expect(schemaFields({ type: "object", properties: {} })).toEqual([]);
  expect(schemaFields({ type: "object", additionalProperties: { type: "number" } })).toEqual([{ path: "", type: "object", required: true }]);
});
