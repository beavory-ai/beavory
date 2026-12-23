import { expect, it, vi } from "vitest";
import { immutable } from "../../src/helpers/json.js";
import { HumanMessage, MessageCodec, type MessageData } from "../../src/index.js";
import { validateBatch } from "../../src/state/commit.js";
import { initialBatch } from "../../src/testing/storage-conformance.js";

function batch(messages: readonly MessageData[]) {
  const value = initialBatch();
  value.checkpoint.state.messages = messages;
  return value;
}

it("validates proven message snapshots without constructing and cloning Messages", () => {
  const value = batch([MessageCodec.encode(new HumanMessage("history", {
    id: "first", metadata: { tags: ["project"] }, providerState: { signature: "opaque" },
  }))]);
  const clone = vi.spyOn(globalThis, "structuredClone");
  try {
    validateBatch(value);
    expect(clone).not.toHaveBeenCalled();
    expect(value.checkpoint.state.messages[0]!.content).toEqual([{ type: "text", text: "history" }]);
  } finally { clone.mockRestore(); }
});

it("still validates schema, roles and content semantics in proven JSON snapshots", () => {
  const message = MessageCodec.encode(new HumanMessage("valid", { id: "message" }));
  for (const [patch, code] of [
    [{ schemaVersion: 99 }, "SchemaIncompatible"], [{ id: "" }, "InvalidMessage"],
    [{ role: "unknown" }, "InvalidMessage"], [{ role: "tool" }, "InvalidMessage"],
    [{ content: [{ type: "unknown" }] }, "InvalidMessage"],
    [{ content: [{ type: "text", text: 1 }] }, "InvalidMessage"],
    [{ content: [{ type: "text", text: "x", metadata: [] }] }, "InvalidMessage"],
    [{ content: [{ type: "tool-call", toolCallId: "c", toolName: "work", arguments: [] }] }, "InvalidMessage"],
    [{ content: [{ type: "data" }] }, "InvalidMessage"],
    [{ content: [{ type: "file", mediaType: "", data: "x" }] }, "InvalidMessage"],
  ] as const) {
    const invalid = immutable({ ...message, ...patch });
    expect(() => validateBatch(batch([invalid as never]))).toThrowError(expect.objectContaining({ code }));
  }
});

it("preserves string normalization and unusual array clone errors", () => {
  const message = MessageCodec.encode(new HumanMessage("valid", { id: "message" }));
  for (const string of [{ ...message, content: "text" }, immutable({ ...message, content: "text" })])
    expect(() => validateBatch(batch([string as never]))).not.toThrow();
  const parts = [{ type: "text" as const, text: "x" }];
  Object.assign(parts, { extra: () => { } });
  expect(() => validateBatch(batch([{ ...message, content: parts }]))).toThrowError(expect.objectContaining({ name: "DataCloneError" }));
});

it("keeps cross-message identity and tool-call validation for frozen inputs", () => {
  const message = MessageCodec.encode(new HumanMessage("valid", { id: "same" }));
  expect(() => validateBatch(batch([message, message]))).toThrowError(expect.objectContaining({ code: "InvalidMessage" }));
  const call = immutable({
    schemaVersion: 1, id: "call", role: "assistant", content: [
      { type: "tool-call", toolCallId: "c", toolName: "work", arguments: {} },
    ]
  });
  const terminal = batch([call as never]);
  terminal.checkpoint.cause = "Terminal";
  expect(() => validateBatch(terminal)).toThrowError(expect.objectContaining({ code: "InvalidMessage" }));
  const unmatched = immutable({ schemaVersion: 1, id: "result", role: "tool", toolCallId: "absent", content: [] });
  expect(() => validateBatch(batch([unmatched as never]))).toThrowError(expect.objectContaining({ code: "InvalidMessage" }));
});

it("rejects records repeated within a kind and accepts the same id under two kinds", () => {
  const entry = (kind: "streams" | "turns") => ({ kind, id: "same", threadId: "t1", data: { id: "same" } }) as never;
  const value = { ...initialBatch(), records: [entry("streams"), entry("streams")] };
  expect(() => validateBatch(value)).toThrowError(expect.objectContaining({
    code: "InvalidData",
    details: { target: "record", issues: ["records.1.id: expected an id unique within its kind"] },
  }));
  expect(() => validateBatch({ ...initialBatch(), records: [entry("streams"), entry("turns")] })).not.toThrow();
});

it("names the record, plugin state or metadata that holds unstorable text", () => {
  const issue = "expected text without U+0000 or lone surrogates";
  const stream = { kind: "streams", id: "s", threadId: "t1", data: { id: "s", note: "a\u0000b" } } as never;
  expect(() => validateBatch({ ...initialBatch(), records: [stream] })).toThrowError(expect.objectContaining({
    code: "InvalidData", details: { target: "record", issues: [`records.0.data: ${issue}`] },
  }));
  const withState = initialBatch();
  withState.checkpoint.state.pluginStates = [{
    pluginId: "p", namespace: "notes", ownerType: "thread", ownerId: "t1", version: 1, revision: 1, data: "\ud800",
  }];
  expect(() => validateBatch(withState)).toThrowError(expect.objectContaining({
    code: "InvalidData", details: { target: "state", namespace: "notes", issues: [`value: ${issue}`] },
  }));
  const withMetadata = initialBatch();
  withMetadata.checkpoint.state.metadata = { title: "a\u0000b" };
  expect(() => validateBatch(withMetadata)).toThrowError(expect.objectContaining({
    code: "InvalidData", details: { target: "metadata", issues: [`value: ${issue}`] },
  }));
});
