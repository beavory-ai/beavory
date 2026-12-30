import { expect, it } from "vitest";
import { checkExpected } from "../src/expected.js";
import type { EvalToolCall, Expected } from "../src/types.js";

const call = (tool: string, args: object = {}, status: EvalToolCall["status"] = "succeeded"): EvalToolCall => ({ toolName: tool, arguments: args as never, status, output: null, error: null, real: false });
const passes = (expected: Expected, text: string, tools: EvalToolCall[] = []) => checkExpected(expected, { text, tools }).map(({ passed }) => passed);

it("compares texts without regard to case", () => {
  expect(passes({ includes: ["đơn 1042", "refund"], excludes: ["LỖI"] }, "Refunded ĐƠN 1042")).toEqual([true, true, true]);
  expect(passes({ includes: ["missing"], excludes: ["refunded"] }, "Refunded")).toEqual([false, false]);
  // The same letters, composed and decomposed.
  expect(passes({ includes: ["Đã hoàn tiền".normalize("NFD")] }, "đã hoàn tiền".normalize("NFC"))).toEqual([true]);
});

it("compares the given arguments of a call and ignores others", () => {
  const tools = [call("refund", { orderId: 1042, note: "x", lines: [{ a: 1, b: 2 }] })];
  const made = (args?: object, tool = "refund") => passes({ calls: [{ tool, ...(args ? { arguments: args as never } : {}) }] }, "", tools)[0];
  expect([made(), made({ orderId: 1042 }), made({ lines: [{ b: 2, a: 1 }] })]).toEqual([true, true, true]);
  expect([made({ orderId: 1043 }), made(undefined, "cancel"), made({ missing: null })]).toEqual([false, false, false]);
});

it("does not count one call for two expected ones", () => {
  const twice: Expected = { calls: [{ tool: "refund" }, { tool: "refund", arguments: { orderId: 1 } }] };
  expect(passes(twice, "", [call("refund", { orderId: 1 })])).toContain(false);
  expect(passes(twice, "", [call("refund", { orderId: 1 }), call("refund", { orderId: 2 })])).toEqual([true, true]);
});

it("checks the order, with other calls between", () => {
  const expected: Expected = { calls: [{ tool: "find" }, { tool: "refund" }], callsInOrder: true };
  expect(passes(expected, "", [call("find"), call("note"), call("refund")])).toEqual([true, true, true]);
  expect(passes(expected, "", [call("refund"), call("find")])).toEqual([true, true, false]);
  expect(passes(expected, "", [call("refund"), call("find"), call("refund")])).toEqual([true, true, true]);
});

it("counts a call that failed in the tool, but not a denied one, which notCalls still forbids", () => {
  expect(passes({ calls: [{ tool: "refund" }] }, "", [call("refund", {}, "failed")])).toEqual([true]);
  const tools = [call("refund", {}, "denied")];
  expect(passes({ calls: [{ tool: "refund" }] }, "", tools)).toEqual([false]);
  expect(passes({ notCalls: ["refund", "cancel"] }, "", tools)).toEqual([false, true]);
});

it("has no check for no expectation and for a model answer", () => {
  expect(checkExpected({}, { text: "", tools: [] })).toEqual([]);
  expect(checkExpected({ answer: "Yes", callsInOrder: true }, { text: "", tools: [] })).toEqual([]);
});
