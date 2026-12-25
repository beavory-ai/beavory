import type { Attributes } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import type { MessageData, ModelRequest } from "@beavory/core";
import { genAIMessages } from "./messages.js";
import type { ObservationAttributes, ObservationType } from "./types.js";

/**
 * Keys of the Beavory-specific span attributes. Payload values are JSON strings.
 * Metadata is one attribute per key under `METADATA_PREFIX`.
 */
export const TRACE_ATTRIBUTE = {
  OBSERVATION_TYPE: "beavory.observation.type",
  INPUT: "beavory.input",
  OUTPUT: "beavory.output",
  USAGE: "beavory.usage",
  MODEL_PARAMETERS: "beavory.model.parameters",
  COMPLETION_START_TIME: "beavory.completion_start_time",
  LEVEL: "beavory.level",
  STATUS_MESSAGE: "beavory.status_message",
  INSTRUCTIONS: "beavory.instructions",
  TRACE_NAME: "beavory.trace.name",
  TRACE_TAGS: "beavory.trace.tags",
  METADATA_PREFIX: "beavory.metadata.",
} as const;

/** Shared spans contain standard GenAI fields and lossless Beavory payloads. */
export function observationAttributes(
  type: ObservationType,
  value: ObservationAttributes,
  content = true,
): Attributes {
  const result: Attributes = { [TRACE_ATTRIBUTE.OBSERVATION_TYPE]: type };
  for (const [key, data] of Object.entries({
    [TRACE_ATTRIBUTE.INPUT]: content ? value.input : undefined,
    [TRACE_ATTRIBUTE.OUTPUT]: content ? value.output : undefined,
    [TRACE_ATTRIBUTE.USAGE]: value.usage,
    [TRACE_ATTRIBUTE.MODEL_PARAMETERS]: value.modelParameters,
  }))
    if (data !== undefined) result[key] = JSON.stringify(data);
  if (value.completionStartTime !== undefined)
    result[TRACE_ATTRIBUTE.COMPLETION_START_TIME] =
      value.completionStartTime.toISOString();
  for (const [key, data] of Object.entries(value.metadata ?? {}))
    if (data !== undefined)
      result[TRACE_ATTRIBUTE.METADATA_PREFIX + key] = JSON.stringify(data);
  if (value.level !== undefined) result[TRACE_ATTRIBUTE.LEVEL] = value.level;
  if (value.statusMessage !== undefined)
    result[TRACE_ATTRIBUTE.STATUS_MESSAGE] = value.statusMessage;
  if (value.model !== undefined) result["gen_ai.request.model"] = value.model;
  if (typeof value.metadata?.providerId === "string")
    result["gen_ai.provider.name"] = value.metadata.providerId;
  const operation = {
    agent: "invoke_agent",
    generation: "chat",
    tool: "execute_tool",
    span: undefined,
  }[type];
  if (operation) result["gen_ai.operation.name"] = operation;
  if (type === "tool") {
    if (typeof value.metadata?.toolDescription === "string")
      result["gen_ai.tool.description"] = value.metadata.toolDescription;
    if (typeof value.metadata?.toolCallId === "string")
      result["gen_ai.tool.call.id"] = value.metadata.toolCallId;
    if (content && value.input !== undefined)
      result["gen_ai.tool.call.arguments"] = JSON.stringify(value.input);
    const output = value.output as MessageData | undefined;
    if (content && output?.role === "tool") {
      const part = genAIMessages([output])[0]!.parts[0]!;
      if ("response" in part)
        result["gen_ai.tool.call.result"] = JSON.stringify(part.response);
    }
  }
  if (type === "generation") {
    const request = value.input as ModelRequest | undefined;
    if (request?.tools)
      result["gen_ai.tool.definitions"] = JSON.stringify(
        request.tools.map((tool) => ({
          type: "function",
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        })),
      );
    // Instructions and messages are content; tool definitions are not.
    if (content) {
      const instructions = request?.instructions?.sections
        .filter((section) => section.content.length > 0)
        .map((section) => ({ type: "text", content: section.content }));
      if (instructions?.length)
        result["gen_ai.system_instructions"] = JSON.stringify(instructions);
      if (request?.messages)
        result["gen_ai.input.messages"] = JSON.stringify(
          genAIMessages(request.messages),
        );
      const output = value.output as MessageData | undefined;
      if (output?.content)
        result["gen_ai.output.messages"] = JSON.stringify(
          genAIMessages([output]),
        );
    }
  }
  for (const [key, count] of Object.entries({
    input_tokens: value.usage?.inputTokens,
    output_tokens: value.usage?.outputTokens,
    "cache_read.input_tokens": value.usage?.cacheReadInputTokens,
    "cache_creation.input_tokens": value.usage?.cacheWriteInputTokens,
    "reasoning.output_tokens": value.usage?.reasoningOutputTokens,
  }))
    if (count !== null && count !== undefined)
      result["gen_ai.usage." + key] = count;
  return result;
}

/** Undefined when absent or unparsable, e.g. cut by an attribute length limit. */
export function readJson<T>(span: ReadableSpan, key: string): T | undefined {
  const value = span.attributes[key];
  if (typeof value !== "string") return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

/** Exporter-specific snapshots keep mappings isolated from the original span. */
export function mappedSpan(
  span: ReadableSpan,
  attributes: Attributes,
  resource = span.resource,
): ReadableSpan {
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    status: span.status,
    attributes,
    links: span.links,
    events: span.events,
    duration: span.duration,
    ended: span.ended,
    resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}
