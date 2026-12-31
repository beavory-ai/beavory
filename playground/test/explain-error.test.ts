import { expect, it } from "vitest";
import { explainError } from "../src/lib/explain-error";

const HIDDEN = "Runtime request failed", provider = { source: "provider", message: HIDDEN, modelId: "hy4" } as const;

it("says what the status of the model provider tells when the server hides its message", () => {
  expect(explainError({ ...provider, details: { status: 402 } })).toBe("The model provider answered 402 for hy4: it wants payment, so check the credits of your account there.");
  expect(explainError({ ...provider, details: { status: 503 } })).toBe("The model provider answered 503 for hy4: it has a problem of its own.");
  expect(explainError({ ...provider, details: { status: 418 } })).toBe("The model provider answered 418 for hy4.");
  expect(explainError(provider)).toBe("The call to the model provider failed for hy4.");
});

it("leaves every other message as it is", () => {
  expect(explainError({ ...provider, message: "No such model" })).toBe("No such model");
  expect(explainError({ source: "tool", message: HIDDEN, details: { status: 402 } })).toBe(HIDDEN);
});

it("a failed graph tells what its node failed with", () => {
  expect(explainError({ message: "Node pay failed", details: { node: "pay", cause: { message: "Card declined" } } })).toBe("Node pay failed: Card declined");
  expect(explainError({ message: "Node pay failed", details: { node: "pay" } })).toBe("Node pay failed");
});
