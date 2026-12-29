import { expect, it } from "vitest";
import type { State } from "@beavory/client";
import { transcript } from "../src/lib/transcript";

const message = (id: string, role: string, content: unknown[], more = {}) => ({ schemaVersion: 1, id, role, content, ...more });
const call = { type: "tool-call", toolCallId: "c1", toolName: "refund", arguments: { order: "42" } };
const text = (value: string) => ({ type: "text", text: value });
const read = (messages: unknown[], tools: unknown[] = []) => transcript({ messages, tools } as unknown as State);

it("joins an answer over several model calls and puts each result in its call", () => {
  expect(read([
    message("1", "user", [text("Refund")]), message("2", "assistant", [text("Sure"), call]),
    message("3", "tool", [text("refunded")], { toolCallId: "c1" }), message("4", "assistant", [text("Done")]), message("5", "user", [text("Thanks")]),
  ])).toEqual([
    { kind: "user", id: "1", parts: [text("Refund")] },
    {
      kind: "answer", id: "2", messageIds: ["2", "4"], parts: [
        text("Sure"), { type: "tool", id: "c1", name: "refund", arguments: { order: "42" }, status: "succeeded", result: [text("refunded")], error: null }, text("Done"),
      ]
    },
    { kind: "user", id: "5", parts: [text("Thanks")] },
  ]);
});

it("shows the live status and error of a tool, and a call that never ran", () => {
  const error = { code: "Broken", message: "no" };
  const parts = (tools: unknown[]) => (read([message("2", "assistant", [call])], tools)[0] as { parts: unknown[] }).parts[0];
  expect(parts([{ toolCallId: "c1", status: "failed", error, result: null }])).toMatchObject({ status: "failed", error });
  expect(parts([])).toMatchObject({ status: "none", result: null });
});

it("hides the message Beavory adds to ask for a valid output again, and system messages", () => {
  expect(read([
    message("0", "system", [text("x")]), message("1", "assistant", [text("{")]),
    message("2", "user", [text("fix")], { metadata: { beavoryOutputRepair: true } }), message("3", "assistant", [text("{}")]),
  ])).toMatchObject([{ kind: "answer", messageIds: ["1", "3"] }]);
});
