import { expect, it } from "vitest";
import { vectorStoreConformance } from "@beavory/rag/testing/vector-store-conformance";

it("rejects a maxDimensions that is not a positive safe integer when the suite is registered", () => {
  const factory = () => Promise.reject(new Error("not called"));
  for (const maxDimensions of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])
    expect(() => vectorStoreConformance("invalid", factory, { maxDimensions }))
      .toThrow(expect.objectContaining({ name: "BeavoryRagError", code: "InvalidConfiguration" }));
});
