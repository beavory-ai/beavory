import { expect, it } from "vitest";
import { normalizeInstruction, HumanMessage, ToolMessage } from "@beavory/core";
import { decodeOutput, encodeInput } from "../src/codec.js";
const ref = { providerId: "openai", modelId: "fixture" };
it("encodes JSON tool data and keeps message and part metadata out of provider input", () => {
  const input = encodeInput({
    model: ref,
    instructions: normalizeInstruction(""),
    messages: [
      new ToolMessage(
        [
          {
            type: "data",
            data: { sum: 3 },
            metadata: { source: "application" },
          },
        ],
        { toolCallId: "sum-call", metadata: { source: "cache" } },
      ),
    ],
    tools: [],
  });
  expect(input).toEqual([
    { type: "function_call_output", call_id: "sum-call", output: '{"sum":3}' },
  ]);
});
it("sends all user text parts without interpreting their metadata", () => {
  const input = encodeInput({
    model: ref,
    instructions: normalizeInstruction(""),
    tools: [],
    messages: [
      new HumanMessage([
        { type: "text", text: "question", metadata: { label: "first" } },
        { type: "text", text: "context", metadata: { hidden: true } },
      ]),
    ],
  });
  expect(input).toEqual([
    {
      role: "user",
      content: [
        { type: "input_text", text: "question" },
        { type: "input_text", text: "context" },
      ],
    },
  ]);
});
it("roundtrips ordered reasoning and two function calls with opaque IDs", () => {
  const items = [
    { type: "reasoning", id: "r", summary: [], encrypted_content: "secret" },
    {
      type: "function_call",
      id: "f1",
      call_id: "c1",
      name: "one",
      arguments: '{"x":1}',
    },
    {
      type: "function_call",
      id: "f2",
      call_id: "c2",
      name: "two",
      arguments: "{}",
    },
  ];
  const message = decodeOutput(items, ref, "response");
  expect(
    message.content
      .filter((p) => p.type === "tool-call")
      .map((p) => p.toolCallId),
  ).toEqual(["c1", "c2"]);
  const input = encodeInput({
    model: ref,
    instructions: normalizeInstruction(""),
    messages: [
      new HumanMessage("ask"),
      message,
      new ToolMessage("ok", { toolCallId: "c1" }),
    ],
    tools: [],
  });
  expect(input.slice(1, 4)).toEqual(items);
  expect(input[4]).toMatchObject({
    type: "function_call_output",
    call_id: "c1",
    output: "ok",
  });
  // Another model gets the stored content without the encrypted reasoning item.
  expect(
    encodeInput({
      model: { providerId: "other", modelId: "x" },
      instructions: normalizeInstruction(""),
      messages: [message],
      tools: [],
    }),
  ).toEqual(items.slice(1).map(({ id: _id, ...item }) => item));
});
it("rejects malformed tool arguments and unsupported parts without losing content", () => {
  expect(() =>
    decodeOutput(
      [
        {
          type: "function_call",
          call_id: "x",
          name: "bad",
          arguments: "{broken",
        },
      ],
      ref,
      "r",
    ),
  ).toThrow();
  expect(() =>
    encodeInput({
      model: ref,
      instructions: normalizeInstruction(""),
      messages: [
        new HumanMessage([
          { type: "audio", data: "xx", mediaType: "audio/wav" },
        ]),
      ],
      tools: [],
    }),
  ).toThrow();
});
it("sends images and files as URLs or data URLs and rejects tool output without a call id", () => {
  const encode = (messages: ConstructorParameters<typeof HumanMessage>[0][]) =>
    encodeInput({
      model: ref,
      instructions: normalizeInstruction(""),
      tools: [],
      messages: messages.map((content) => new HumanMessage(content)),
    });
  const [message] = encode([[
    { type: "image", mediaType: "image/png", data: "http://example.test/a.png" },
    { type: "image", mediaType: "image/png", data: "aGk=" },
    { type: "file", mediaType: "application/pdf", data: "aGk=" },
    { type: "file", mediaType: "application/pdf", data: "data:application/pdf;base64,aGk=" },
  ]]) as any[];
  expect(message.content.map((part: any) => part.image_url ?? part.file_data)).toEqual([
    "http://example.test/a.png",
    "data:image/png;base64,aGk=",
    "data:application/pdf;base64,aGk=",
    "data:application/pdf;base64,aGk=",
  ]);
  expect(() =>
    encodeInput({
      model: ref,
      instructions: normalizeInstruction(""),
      tools: [],
      messages: [new ToolMessage("ok")],
    }),
  ).toThrow(expect.objectContaining({ code: "InvalidMessage" }));
});
