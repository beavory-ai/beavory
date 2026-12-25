import { AssistantMessage, MessageCodec, defineTool } from "@beavory/core";
import { z } from "zod";

export const INSTRUCTIONS = "You are a benchmark agent.";
export const INPUT = "What is 2 + 3?";
export const ANSWER = "ok";
export const STREAM_DELTAS = Array.from({ length: 100 }, (_, index) => "w" + index + " ");
const TOOL_NAME = "add";

/** Answers at once and keeps nothing, so it can run thousands of calls. A tool case asks for `add` until its result is there. */
export function fixedModel({ tool = false, deltas = [ANSWER] } = {}) {
  return {
    ref: { providerId: "benchmark", modelId: "fixed" },
    validate() { },
    async *stream(request, { now }) {
      const call = tool && request.messages.at(-1).role !== "tool";
      const answer = deltas.join("");
      const message = MessageCodec.encode(new AssistantMessage(call
        ? [{ type: "tool-call", toolCallId: crypto.randomUUID(), toolName: TOOL_NAME, arguments: { a: 2, b: 3 } }]
        : answer));
      const identity = { messageId: message.id, partId: "part-0", partIndex: 0 };
      const started = { ...identity, startedAt: now(), boundary: "observed" };
      if (call) {
        yield { ...started, type: "tool.call.start", toolCallId: message.content[0].toolCallId, toolName: TOOL_NAME };
        yield { ...message.content[0], ...started, type: "tool.call.end", endedAt: now(), status: "completed" };
      } else {
        yield { ...started, type: "text.start" };
        for (const delta of deltas) yield { ...identity, type: "text.delta", delta };
        yield { ...started, type: "text.end", endedAt: now(), status: "completed", text: answer };
      }
      yield { type: "response", response: { message, finishReason: call ? "tool_calls" : "stop" } };
    },
  };
}

export function addTool(onRun) {
  return defineTool({
    name: TOOL_NAME, description: "Add two numbers.", inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: ({ a, b }) => { onRun(); return { sum: a + b }; },
  });
}

export const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
