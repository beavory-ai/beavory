import { expect, it } from "vitest";
import { TessarRagError } from "@tessar/rag";
import { predicate } from "../src/vector-validation.js";

it("rejects an explicit undefined metadata filter value instead of dropping the condition", () => {
  expect(() => predicate({ metadata: { year: undefined } })).toThrow(expect.objectContaining({ code: "InvalidData" }));
  expect(() => predicate({ metadata: { team: "core", year: undefined } })).toThrow(TessarRagError);
});
