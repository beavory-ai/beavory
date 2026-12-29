import { expect, it } from "vitest";
import { findApproval, SavedResults } from "../src/saved-results.js";
import type { SavedApproval, SavedToolResult } from "../src/types.js";

const saved = (output: string, args: Record<string, unknown> | null = { a: 1, b: { c: [1, 2] } }): SavedToolResult =>
  args ? { tool: "find", arguments: args as never, output } : { tool: "find", anyArguments: true, output };
const outputs = (results: SavedToolResult[], calls: Record<string, unknown>[]) => {
  const store = new SavedResults(results);
  return calls.map((args) => store.take("find", args as never)?.output);
};

it("ignores the order of keys, not of an array", () => {
  expect(outputs([saved("x")], [{ b: { c: [1, 2] }, a: 1 }, { a: 1, b: { c: [2, 1] } }, { a: 1 }])).toEqual(["x", undefined, undefined]);
  expect(new SavedResults([saved("x")]).take("other", { a: 1, b: { c: [1, 2] } })).toBeUndefined();
});

it("gives equal calls their results in order and then repeats the last", () => {
  const args = { a: 1 };
  expect(outputs([saved("1", args), saved("other", { a: 2 }), saved("2", args)], [args, args, args, { a: 2 }])).toEqual(["1", "2", "2", "other"]);
});

it("prefers an exact result over one for any arguments, which has an order of its own", () => {
  expect(outputs([saved("any 1", null), saved("exact", { a: 1 }), saved("any 2", null)], [{ a: 1 }, { a: 5 }, { a: 1 }, { a: 6 }, { a: 7 }]))
    .toEqual(["exact", "any 1", "exact", "any 2", "any 2"]);
});

const interrupt = (payload: unknown = null) => ({ definitionId: "approve", payload }) as never;
const approval: SavedApproval = { interruption: "approve", tool: "refund", arguments: { orderId: 1042 }, value: true };

it("uses an approval only for its question, tool and arguments", () => {
  const find = (tool: string, args: object, definitionId = "approve") => findApproval([approval], { definitionId, payload: null } as never, { tool, arguments: args as never });
  expect(find("refund", { orderId: 1042 })).toBe(approval);
  expect(find("refund", { orderId: 1043 })).toBeUndefined();
  expect(find("cancel", { orderId: 1042 })).toBeUndefined();
  expect(find("refund", { orderId: 1042 }, "other")).toBeUndefined();
  expect(findApproval([approval], interrupt(), null)).toBeUndefined();
});

it("compares the payload when the question belongs to no tool call", () => {
  const plain: SavedApproval = { interruption: "approve", payload: { amount: 5 }, value: true };
  expect(findApproval([plain], interrupt({ amount: 5 }), null)).toBe(plain);
  expect(findApproval([plain], interrupt({ amount: 6 }), null)).toBeUndefined();
  expect(findApproval([plain], interrupt({ amount: 5 }), { tool: "refund", arguments: {} })).toBeUndefined();
  // Without a payload an approval fits only a question without one.
  expect(findApproval([{ interruption: "approve", value: true }], interrupt({ amount: 5 }), null)).toBeUndefined();
  expect(findApproval([{ interruption: "approve", value: true }], interrupt(), null)).toBeDefined();
});
