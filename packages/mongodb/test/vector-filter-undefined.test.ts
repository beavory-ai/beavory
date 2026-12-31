import { expect, it } from "vitest";
import { BeavoryRagError } from "@beavory/rag";
import { predicate } from "../src/vector-validation.js";

it("rejects an explicit undefined metadata filter value as a malformed option instead of dropping the condition", () => {
  expect(() => predicate({ metadata: { year: undefined } })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  expect(() => predicate({ metadata: { team: "core", year: undefined } })).toThrow(BeavoryRagError);
});
