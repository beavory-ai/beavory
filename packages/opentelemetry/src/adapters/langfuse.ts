import type { Attributes } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import type { ModelRequest, ModelUsage } from "@beavory/core";
import { TRACE_ATTRIBUTE, mappedSpan, readJson } from "../attributes.js";
import { OTLPAdapter } from "./otlp.js";
import { inputMessages } from "../messages.js";

export interface LangfuseOptions {
  publicKey?: string;
  secretKey?: string;
  /** Cloud region or self-hosted base URL. Defaults to LANGFUSE_BASE_URL or EU Cloud. */
  baseURL?: string;
  prompt?: { name: string; version: number };
}

// Langfuse buckets are exclusive; cached/reasoning tokens already belong to totals.
function usageDetails(usage: ModelUsage): Record<string, number> | undefined {
  const details: Record<string, number> = {};
  const read = usage.cacheReadInputTokens,
    write = usage.cacheWriteInputTokens;
  if (usage.inputTokens !== null) {
    if ((read ?? 0) + (write ?? 0) <= usage.inputTokens) {
      details.input = usage.inputTokens - (read ?? 0) - (write ?? 0);
      if (read !== null) details.input_cached_tokens = read;
      if (write !== null) details.input_cache_write = write;
    } else details.input = usage.inputTokens;
  } else {
    if (read !== null) details.input_cached_tokens = read;
    if (write !== null) details.input_cache_write = write;
    if (usage.uncachedInputTokens !== null)
      details.input = usage.uncachedInputTokens;
  }
  if (usage.outputTokens !== null) {
    const reasoning = usage.reasoningOutputTokens;
    if (reasoning !== null && reasoning <= usage.outputTokens) {
      details.output = usage.outputTokens - reasoning;
      details.output_reasoning_tokens = reasoning;
    } else details.output = usage.outputTokens;
  } else if (usage.reasoningOutputTokens !== null)
    details.output_reasoning_tokens = usage.reasoningOutputTokens;
  if (usage.totalTokens !== null) details.total = usage.totalTokens;
  return Object.keys(details).length ? details : undefined;
}

/** Maps shared spans to Langfuse ingestion v4; no Langfuse SDK is required. */
export class LangfuseAdapter extends OTLPAdapter {
  readonly #prompt?: { name: string; version: number };
  constructor(options: LangfuseOptions = {}) {
    const publicKey = options.publicKey ?? process.env.LANGFUSE_PUBLIC_KEY;
    const secretKey = options.secretKey ?? process.env.LANGFUSE_SECRET_KEY;
    if (!publicKey || !secretKey)
      throw Error(
        "Langfuse requires publicKey and secretKey or LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY",
      );
    const base = (
      options.baseURL ??
      process.env.LANGFUSE_BASE_URL ??
      "https://cloud.langfuse.com"
    ).replace(/\/+$/, "");
    super({
      endpoint: base + "/api/public/otel/v1/traces",
      headers: {
        Authorization:
          "Basic " +
          Buffer.from(publicKey + ":" + secretKey).toString("base64"),
        "x-langfuse-ingestion-version": "4",
      },
    });
    this.#prompt = options.prompt ? { ...options.prompt } : undefined;
  }
  protected override mapSpan(span: ReadableSpan): ReadableSpan {
    const attributes: Attributes = { ...span.attributes };
    // A Langfuse Session groups invocation traces for one Beavory Thread.
    // The original Beavory Session ID remains in observation metadata.
    if (
      span.attributes[TRACE_ATTRIBUTE.METADATA_PREFIX + "sessionId"] &&
      typeof span.attributes["gen_ai.conversation.id"] === "string"
    )
      attributes["session.id"] = span.attributes["gen_ai.conversation.id"];
    const keys: Record<string, string> = {
      [TRACE_ATTRIBUTE.OBSERVATION_TYPE]: "langfuse.observation.type",
      [TRACE_ATTRIBUTE.TRACE_NAME]: "langfuse.trace.name",
      [TRACE_ATTRIBUTE.TRACE_TAGS]: "langfuse.trace.tags",
      [TRACE_ATTRIBUTE.INPUT]: "langfuse.observation.input",
      [TRACE_ATTRIBUTE.OUTPUT]: "langfuse.observation.output",
      [TRACE_ATTRIBUTE.LEVEL]: "langfuse.observation.level",
      [TRACE_ATTRIBUTE.STATUS_MESSAGE]: "langfuse.observation.status_message",
      [TRACE_ATTRIBUTE.COMPLETION_START_TIME]:
        "langfuse.observation.completion_start_time",
      [TRACE_ATTRIBUTE.MODEL_PARAMETERS]:
        "langfuse.observation.model.parameters",
      "gen_ai.request.model": "langfuse.observation.model.name",
    };
    for (const [key, value] of Object.entries(span.attributes)) {
      const target =
        keys[key] ??
        (key.startsWith(TRACE_ATTRIBUTE.METADATA_PREFIX)
          ? key.replace(TRACE_ATTRIBUTE.METADATA_PREFIX, "langfuse.observation.metadata.")
          : undefined);
      if (target && value !== undefined) attributes[target] = value;
    }
    const request = readJson<Partial<ModelRequest>>(span, TRACE_ATTRIBUTE.INPUT);
    if (request?.instructions && request.messages) {
      const { instructions, ...input } = request;
      attributes["langfuse.observation.input"] = JSON.stringify({
        ...input,
        messages: inputMessages({ instructions, messages: request.messages }),
      });
    }
    const usage = readJson<ModelUsage>(span, TRACE_ATTRIBUTE.USAGE);
    const details = usage && usageDetails(usage);
    if (details)
      attributes["langfuse.observation.usage_details"] =
        JSON.stringify(details);
    if (
      this.#prompt &&
      span.attributes[TRACE_ATTRIBUTE.OBSERVATION_TYPE] === "generation" &&
      readJson(span, TRACE_ATTRIBUTE.METADATA_PREFIX + "purpose") !== "auxiliary"
    ) {
      attributes["langfuse.observation.prompt.name"] = this.#prompt.name;
      attributes["langfuse.observation.prompt.version"] = this.#prompt.version;
    }
    return mappedSpan(span, attributes);
  }
}
