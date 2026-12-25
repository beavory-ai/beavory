import { expect, it } from "vitest";
import { BeavoryError, errorInfo } from "@beavory/core";
import { TypeSafeAPIError, TypeSafeResponseError } from "../src/index.js";

it("inherits the shared guard and preserves concrete fields and provider source", () => {
  const http = new TypeSafeAPIError(429, { detail: "busy" }, "request-1");
  const malformed = new TypeSafeResponseError("Invalid response", "raw body");
  expect(BeavoryError.isInstance(http)).toBe(true);
  expect(BeavoryError.isInstance(malformed)).toBe(true);
  expect(TypeSafeAPIError.isInstance(http)).toBe(true);
  expect(TypeSafeAPIError.isInstance(malformed)).toBe(false);
  expect(TypeSafeResponseError.isInstance(malformed)).toBe(true);
  expect(Object.hasOwn(TypeSafeAPIError, "isInstance")).toBe(false);
  expect(http).toMatchObject({ status: 429, body: { detail: "busy" }, requestId: "request-1", source: "provider" });
  expect(errorInfo(http, { source: "tool", toolName: "guardrail" })).toMatchObject({
    source: "provider", name: "TypeSafeAPIError", code: "TypeSafeAPIError",
    details: { status: 429, body: { detail: "busy" }, requestId: "request-1" },
  });
  expect(malformed.toJSON()).toMatchObject({ source: "provider", code: "TypeSafeResponseError", details: { body: "raw body" } });
});

it("reports an HTTP failure as retryable for 408, 429 and 5xx, like core's errorInfo rule", () => {
  for (const [status, retryable] of [[503, true], [500, true], [429, true], [408, true], [400, false], [404, false]] as const) {
    const error = new TypeSafeAPIError(status, null, null);
    expect(error.retryable).toBe(retryable);
    expect(errorInfo(error).retryable).toBe(retryable);
  }
});
