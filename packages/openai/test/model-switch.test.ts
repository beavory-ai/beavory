import { expect, it } from "vitest";
import {
  AssistantMessage,
  HumanMessage,
  MessageCodec,
  ToolMessage,
  normalizeInstruction,
  type MessageData,
} from "@tessar/core";
import { OpenAIChat } from "../src/provider.js";
import { decodeOutput, encodeInput } from "../src/codec.js";
import { decodeChatMessage, encodeChatMessages } from "../src/chat-codec.js";

type Api = "responses" | "chat-completions";
const model = (api: Api, extra: object = {}) =>
  new OpenAIChat({ apiKey: "test", model: "first", api, connectionId: "main", ...extra });

/** An assistant turn with encrypted reasoning, text and one tool call, as `api` decodes it. */
function answer(source: OpenAIChat<Api>, api: Api): MessageData {
  const message =
    api === "responses"
      ? decodeOutput(
          [
            { type: "reasoning", id: "r1", summary: [{ type: "summary_text", text: "thinking" }], encrypted_content: "secret" },
            { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "Card 4242", annotations: [] }] },
            { type: "function_call", id: "f1", call_id: "call-1", name: "lookup", arguments: '{"q":"x"}' },
          ],
          source.ref,
          "answer",
          source.connection,
        )
      : decodeChatMessage(
          {
            role: "assistant",
            content: "Card 4242",
            reasoning_content: "thinking",
            tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }],
          },
          source.ref,
          "answer",
          source.connection,
        );
  return JSON.parse(JSON.stringify(MessageCodec.encode(message)));
}

function history(source: OpenAIChat<Api>, api: Api): MessageData[] {
  return [
    MessageCodec.encode(new HumanMessage("ask")),
    answer(source, api),
    MessageCodec.encode(new ToolMessage("found", { toolCallId: "call-1" })),
  ];
}

function encode(target: OpenAIChat<Api>, api: Api, messages: MessageData[]) {
  const request = { model: target.ref, instructions: normalizeInstruction(""), tools: [], messages };
  target.validate(request);
  return api === "responses"
    ? encodeInput(request, target.connection)
    : encodeChatMessages(request, target.connection);
}

const rebuilt = {
  responses: [
    { role: "user", content: [{ type: "input_text", text: "ask" }] },
    { role: "assistant", content: [{ type: "output_text", text: "Card 4242", annotations: [] }] },
    { type: "function_call", call_id: "call-1", name: "lookup", arguments: '{"q":"x"}' },
    { type: "function_call_output", call_id: "call-1", output: "found" },
  ],
  "chat-completions": [
    { role: "user", content: "ask" },
    {
      role: "assistant",
      content: "Card 4242",
      tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }],
    },
    { role: "tool", tool_call_id: "call-1", content: "found" },
  ],
};

const switches: [string, Api, () => OpenAIChat<Api>, Api, () => OpenAIChat<Api>][] = [];
for (const api of ["responses", "chat-completions"] as const) {
  switches.push(
    [`${api} same provider, other model`, api, () => model(api), api, () => model(api, { model: "second" })],
    [`${api} other providerId`, api, () => model(api), api, () => model(api, { providerId: "router", baseURL: "https://router.test/v1" })],
    [`${api} other connection`, api, () => model(api), api, () => model(api, { connectionId: "backup", baseURL: "https://backup.test/v1" })],
  );
}
switches.push(
  ["Responses to Chat Completions", "responses", () => model("responses"), "chat-completions", () => model("chat-completions")],
  ["Chat Completions to Responses", "chat-completions", () => model("chat-completions"), "responses", () => model("responses")],
);

it.each(switches)("rebuilds history from content after a switch: %s", (_name, fromApi, from, toApi, to) => {
  const messages = history(from(), fromApi);
  expect(encode(to(), toApi, messages)).toEqual(rebuilt[toApi]);
});

it.each(switches)("replays the original provider state after switching back: %s", (_name, fromApi, from, toApi, to) => {
  const original = from(),
    messages = history(original, fromApi);
  encode(to(), toApi, messages);
  const replayed = encode(from(), fromApi, messages);
  if (fromApi === "responses")
    expect(replayed).toContainEqual(expect.objectContaining({ type: "reasoning", encrypted_content: "secret" }));
  else expect(replayed).toContainEqual(expect.objectContaining({ role: "assistant", reasoning_content: "thinking" }));
});

it.each(["responses", "chat-completions"] as const)("%s sends a hook-redacted message redacted instead of replaying its provider state", (api) => {
  const source = model(api),
    messages = history(source, api);
  const assistant = messages[1]!;
  messages[1] = {
    ...assistant,
    content: assistant.content.map((part) => (part.type === "text" ? { ...part, text: "Card [redacted]" } : part)),
  };
  const body = JSON.stringify(encode(source, api, messages));
  expect(body).toContain("Card [redacted]");
  expect(body).not.toContain("4242");
  expect(body).not.toContain("secret");
});

it.each(["responses", "chat-completions"] as const)("%s drops reasoning parts that have no replayable provider state", (api) => {
  const messages = [
    MessageCodec.encode(new HumanMessage("ask")),
    MessageCodec.encode(new AssistantMessage([{ type: "reasoning", text: "private" }, { type: "text", text: "done" }])),
  ];
  const body = JSON.stringify(encode(model(api), api, messages));
  expect(body).toContain("done");
  expect(body).not.toContain("private");
});
