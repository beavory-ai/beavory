import {
  AssistantMessage,
  fail,
  assertJson,
  type ContentPart,
  type JsonValue,
  type ModelRef,
  type ModelRequest,
  type ModelConnectionDescriptor,
} from "@beavory/core";
import {
  functionArguments,
  functionIdentity,
  responseError,
} from "./response-error.js";
import { mediaUrl, REMOTE_FILE_URL } from "./parts.js";
import {
  CONTINUITY_VERSION,
  replayable,
  type Continuity,
} from "./continuity.js";
import type {
  ResponseInput,
  ResponseOutputItem,
} from "openai/resources/responses/responses";

const UNSUPPORTED_CONTEXT = "UnsupportedContext";
const INVALID_MESSAGE = "InvalidMessage";
const CODEC_ID = "openai.responses";
interface ResponsesContinuity extends Continuity {
  codec: typeof CODEC_ID;
  items: JsonValue[];
}
export function encodeInput(
  request: ModelRequest,
  connection?: ModelConnectionDescriptor,
): ResponseInput {
  const input: ResponseInput = [];
  for (const message of request.messages) {
    const state = replayable<ResponsesContinuity>(
      message,
      CODEC_ID,
      request,
      connection,
      (data) => decodeOutput(data.items, request.model, message.id).content,
    );
    if (state) {
      input.push(...(state.items as unknown as ResponseInput));
      continue;
    }
    if (message.role === "tool") {
      if (message.content.some((p) => p.type !== "text" && p.type !== "data"))
        fail(
          UNSUPPORTED_CONTEXT,
          "OpenAI tool output currently requires text or JSON data parts",
        );
      if (!message.toolCallId)
        fail(INVALID_MESSAGE, "Tool history requires toolCallId");
      input.push({
        type: "function_call_output",
        call_id: message.toolCallId,
        output: message.content
          .map((p) =>
            p.type === "text"
              ? p.text
              : p.type === "data"
                ? JSON.stringify(p.data)
                : "",
          )
          .join(""),
      });
      continue;
    }
    const role = message.role;
    let content: any[] = [];
    const flush = () => {
      if (content.length) {
        input.push({ role, content });
        content = [];
      }
    };
    for (const part of message.content) {
      switch (part.type) {
        // Provider reasoning replays only through its own provider state.
        case "reasoning":
          break;
        case "text":
          content.push(
            message.role === "assistant"
              ? { type: "output_text", text: part.text, annotations: [] }
              : { type: "input_text", text: part.text },
          );
          break;
        case "tool-call":
          if (message.role !== "assistant")
            fail(UNSUPPORTED_CONTEXT, "Tool calls require assistant role");
          flush();
          input.push({
            type: "function_call",
            call_id: part.toolCallId,
            name: part.toolName,
            arguments: JSON.stringify(part.arguments),
          });
          break;
        case "image":
          if (message.role !== "user")
            fail(UNSUPPORTED_CONTEXT, "Image input requires user role");
          content.push({
            type: "input_image",
            image_url: mediaUrl(part),
            detail: "auto",
          });
          break;
        case "file":
          if (message.role !== "user")
            fail(UNSUPPORTED_CONTEXT, "File input requires user role");
          content.push({
            type: "input_file",
            ...(REMOTE_FILE_URL.test(part.data)
              ? { file_url: part.data }
              : { file_data: mediaUrl(part), filename: message.id }),
          });
          break;
        default:
          fail(UNSUPPORTED_CONTEXT, "Unsupported OpenAI message part");
      }
    }
    flush();
  }
  return input;
}
export function decodeOutput(
  items: readonly unknown[],
  ref: ModelRef,
  responseId: string,
  connection?: ModelConnectionDescriptor,
): AssistantMessage {
  assertJson(items);
  const parts: ContentPart[] = [];
  const callIds = new Set<string>();
  for (const raw of items) {
    const item = raw as unknown as ResponseOutputItem;
    switch (item.type) {
      case "message":
        for (const content of item.content) {
          if (content.type === "output_text")
            parts.push({ type: "text", text: content.text });
          else if (content.type === "refusal")
            parts.push({ type: "text", text: content.refusal });
          else fail("UnsupportedResponse", "Unsupported OpenAI output content");
        }
        break;
      case "reasoning":
        for (const { text } of [...(item.content ?? []), ...(item.summary ?? [])])
          parts.push({ type: "reasoning", text });
        break;
      case "function_call": {
        const identity = functionIdentity(ref, item.call_id, item.name);
        if (callIds.has(identity.toolCallId))
          throw responseError(ref, "Duplicate function identity");
        callIds.add(identity.toolCallId);
        const args = functionArguments(item.arguments, ref);
        parts.push({
          type: "tool-call",
          toolCallId: identity.toolCallId,
          toolName: identity.toolName,
          arguments: args,
        });
        break;
      }
      default:
        fail("UnsupportedResponse", "Unsupported OpenAI output item");
    }
  }
  return new AssistantMessage(parts, {
    id: responseId,
    providerState: {
      codec: CODEC_ID,
      version: CONTINUITY_VERSION,
      ...ref,
      ...(connection ? { connection: { ...connection } } : {}),
      items: items as JsonValue[],
    },
  });
}
