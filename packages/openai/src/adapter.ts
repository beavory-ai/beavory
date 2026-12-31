import { isDeepStrictEqual } from "node:util";
import OpenAI, { OpenAIError, type ClientOptions } from "openai";
import type {
  ResponseUsage,
  ResponseCreateParamsStreaming,
} from "openai/resources/responses/responses";
import {
  errorInfo,
  MessageCodec,
  fail,
  normalizeUsage,
  assertJson,
  snapshotModelOptions,
  type JsonObject,
  type JsonValue,
  type ModelCallContext,
  type ModelAdapter,
  type ModelChunk,
  type ModelRef,
  type ModelRequest,
  type ModelConnectionDescriptor,
} from "@beavory/core";
import { Parts } from "./parts.js";
import {
  functionArguments,
  functionIdentity,
  markConnectionRetryable,
  responseError,
  PROVIDER_INCOMPLETE,
  PROVIDER_REFUSAL,
  REFUSAL_MESSAGE,
} from "./response-error.js";
import { decodeOutput, encodeInput } from "./codec.js";

const UNSUPPORTED_OPTION = "UnsupportedOption";
export const OPENAI_ENDPOINT = "https://api.openai.com/v1";
/** The provider id OpenAIChat, OpenAIPlugin and OpenAIEmbedding use unless given another. */
export const OPENAI_PROVIDER_ID = "openai";
export const OPENAI_API = { RESPONSES: "responses", CHAT_COMPLETIONS: "chat-completions" } as const;
/** Provider strict mode for structured output unless a request sets its own. */
const DEFAULT_STRICT_OUTPUT = true;
const JSON_SCHEMA_FORMAT = "json_schema";
/** The body field each protocol uses for structured output. */
const OUTPUT_KEY = {
  [OPENAI_API.RESPONSES]: "text",
  [OPENAI_API.CHAT_COMPLETIONS]: "response_format",
} as const;
/** Responses keeps other `text` settings (such as verbosity) beside the output format. */
const RESPONSES_FORMAT_KEY = "format";
const OUTPUT_OWNED_MESSAGE = " is set from the call's outputSchema";
const OUTPUT_CHANGED_MESSAGE = "Provider request cannot change the structured output format";
const STRICT_REQUIRED_MESSAGE =
  "Strict structured output needs every field required: use .nullable() instead of .optional() or .default(), or set strictOutput: false. Not required: ";
/** Keywords whose values are maps of subschemas, lists of subschemas, or one subschema. */
const SCHEMA_MAPS = ["properties", "$defs", "definitions", "patternProperties"];
// Subtrees under not and allOf are left as they are: closing them could change what they match.
const SCHEMA_LISTS = ["anyOf", "oneOf", "prefixItems"];
const SCHEMA_VALUES = ["items", "additionalProperties"];
export interface OpenAIOptions extends ClientOptions {
  providerId?: string;
  /** Strict mode for structured output (default true): the provider enforces the schema but rejects schemas strict mode does not support. */
  strictOutput?: boolean;
}
// Connection settings must never enter either protocol's request body.
export const clientKeys = [
  "apiKey",
  "adminAPIKey",
  "organization",
  "project",
  "webhookSecret",
  "baseURL",
  "dataResidency",
  "timeout",
  "fetchOptions",
  "fetch",
  "maxRetries",
  "defaultHeaders",
  "defaultQuery",
  "dangerouslyAllowBrowser",
  "logLevel",
  "logger",
  "workloadIdentity",
  "credential",
  "provider",
  "x509Transport",
] as const satisfies readonly (keyof ClientOptions)[];
function isSchema(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
/** The structured output part of a body: Responses `text.format`, Chat `response_format`. */
function outputPart(body: JsonObject, api: "responses" | "chat-completions"): JsonValue | undefined {
  const value = body[OUTPUT_KEY[api]];
  return api === OPENAI_API.RESPONSES && isSchema(value) ? value[RESPONSES_FORMAT_KEY] : value;
}
/**
 * A copy of `schema` for OpenAI strict mode: every object closed with `additionalProperties: false`
 * (a Zod object strips unknown keys anyway) and `oneOf` sent as `anyOf`. A property missing from `required` cannot be expressed: UnsupportedOption.
 */
function strictSchema(schema: JsonObject): JsonObject {
  const copy: Record<string, JsonValue> = { ...schema };
  // Strict mode rejects oneOf. Zod renders it only for discriminated unions, whose branches never overlap, so anyOf means the same.
  if (Array.isArray(copy.oneOf) && !("anyOf" in copy)) {
    const { oneOf, ...rest } = copy;
    return strictSchema({ ...rest, anyOf: oneOf });
  }
  for (const key of SCHEMA_MAPS) {
    const map = copy[key];
    if (isSchema(map))
      copy[key] = Object.fromEntries(
        Object.entries(map).map(([name, value]) => [name, isSchema(value) ? strictSchema(value) : value]),
      );
  }
  for (const key of SCHEMA_LISTS) {
    const list = copy[key];
    if (Array.isArray(list))
      copy[key] = list.map((value) => (isSchema(value) ? strictSchema(value) : value));
  }
  for (const key of SCHEMA_VALUES) {
    const value = copy[key];
    if (isSchema(value)) copy[key] = strictSchema(value);
  }
  if (copy.type === "object" || (Array.isArray(copy.type) && copy.type.includes("object"))) {
    const required = Array.isArray(copy.required) ? copy.required : [];
    const missing = Object.keys(isSchema(copy.properties) ? copy.properties : {}).find(
      (name) => !required.includes(name),
    );
    if (missing !== undefined) fail(UNSUPPORTED_OPTION, STRICT_REQUIRED_MESSAGE + missing);
    if (!("additionalProperties" in copy)) copy.additionalProperties = false;
  }
  return copy;
}
export function createClient(options: OpenAIOptions): OpenAI {
  const { providerId, strictOutput, ...clientOptions } = options;
  return new OpenAI(clientOptions);
}
export function validateRequest(
  request: ModelRequest,
  ref: ModelRef,
  api: "responses" | "chat-completions",
): void {
  const chat = api === OPENAI_API.CHAT_COMPLETIONS;
  if (
    request.model.providerId !== ref.providerId ||
    request.model.modelId !== ref.modelId
  )
    fail(
      "UnsupportedContext",
      chat
        ? "Chat model or connection identity mismatch"
        : "Model identity mismatch",
    );
  if (request.model.connectionId !== ref.connectionId)
    fail(
      "UnsupportedContext",
      chat
        ? "Chat model or connection identity mismatch"
        : "Model connection mismatch",
    );
  for (const key of [
    "connectionId",
    "api",
    "model",
    "input",
    "messages",
    "instructions",
    "tools",
    "stream",
    ...(chat ? ["functions", "function_call"] : []),
    ...clientKeys,
  ])
    if (request.options && key in request.options)
      fail(
        UNSUPPORTED_OPTION,
        key +
        (chat
          ? " is owned by the connection or Agent runtime"
          : " is owned by the model connection or Agent runtime"),
      );
  const developer = request.options?.[OUTPUT_KEY[api]];
  if (
    request.output &&
    developer !== undefined &&
    (api === OPENAI_API.CHAT_COMPLETIONS || !isSchema(developer) || RESPONSES_FORMAT_KEY in developer)
  )
    fail(
      UNSUPPORTED_OPTION,
      (api === OPENAI_API.RESPONSES ? OUTPUT_KEY[api] + "." + RESPONSES_FORMAT_KEY : OUTPUT_KEY[api]) +
      OUTPUT_OWNED_MESSAGE,
    );
  validateLoopOptions(request.options ?? {}, api);
}
function validateLoopOptions(
  options: Record<string, unknown>,
  api: "responses" | "chat-completions",
): void {
  if (api === OPENAI_API.RESPONSES) {
    if (
      options.background === true ||
      options.conversation != null ||
      options.previous_response_id != null ||
      options.context_management != null
    )
      fail(
        UNSUPPORTED_OPTION,
        "Provider-managed conversations and background execution are not supported by the Agent loop",
      );
  } else {
    if (options.n != null && options.n !== 1)
      fail(UNSUPPORTED_OPTION, "An Agent consumes one Chat completion choice");
    if ("functions" in options || "function_call" in options)
      fail(
        UNSUPPORTED_OPTION,
        "Legacy function calls are not supported by the Agent loop",
      );
  }
}
function usage(value: ResponseUsage | null | undefined) {
  return normalizeUsage(
    {
      inputTokens: value?.input_tokens,
      outputTokens: value?.output_tokens,
      totalTokens: value?.total_tokens,
      cacheReadInputTokens: value?.input_tokens_details?.cached_tokens,
      cacheWriteInputTokens: value?.input_tokens_details?.cache_write_tokens,
      reasoningOutputTokens: value?.output_tokens_details?.reasoning_tokens,
      uncachedInputTokens:
        value?.input_tokens !== undefined &&
          value?.input_tokens_details?.cached_tokens !== undefined
          ? Math.max(
            0,
            value.input_tokens - value.input_tokens_details.cached_tokens,
          )
          : null,
    },
    value ? JSON.parse(JSON.stringify(value)) : null,
  );
}
export class OpenAIAdapter implements ModelAdapter {
  protected readonly client: OpenAI;
  private readonly strictOutput: boolean;
  constructor(
    options: OpenAIOptions,
    readonly ref: ModelRef,
    client?: OpenAI,
    readonly connection?: ModelConnectionDescriptor,
  ) {
    this.client = client ?? createClient(options);
    this.strictOutput = options.strictOutput ?? DEFAULT_STRICT_OUTPUT;
  }
  /** The native structured output field, set after the request options so it cannot be replaced. Throws UnsupportedOption for a schema strict mode cannot take. */
  protected outputBody(
    request: ModelRequest,
    api: "responses" | "chat-completions",
  ): JsonObject {
    if (!request.output) return {};
    const strict = request.output.strict ?? this.strictOutput;
    let schema = request.output.jsonSchema;
    if (strict) {
      const { $schema: _dialect, ...rest } = strictSchema(schema);
      schema = rest;
    }
    const format = { name: request.output.name, schema, strict };
    const developer = request.options?.[OUTPUT_KEY[api]];
    return api === OPENAI_API.RESPONSES
      ? {
        [OUTPUT_KEY[api]]: {
          ...(isSchema(developer) ? developer : {}),
          [RESPONSES_FORMAT_KEY]: { type: JSON_SCHEMA_FORMAT, ...format },
        },
      }
      : { [OUTPUT_KEY[api]]: { type: JSON_SCHEMA_FORMAT, json_schema: format } };
  }
  protected async prepareBody(
    body: object,
    api: "responses" | "chat-completions",
    context: ModelCallContext,
    structured: boolean,
  ): Promise<JsonObject> {
    if (!context.prepareRequest) return body as JsonObject;
    const snapshot = snapshotModelOptions(body);
    const prepared = await context.prepareRequest(api, snapshot);
    context.signal.throwIfAborted();
    try {
      assertJson(prepared);
    } catch {
      fail("InvalidHookResult", "Provider request body must be JSON data");
    }
    if (!prepared || typeof prepared !== "object" || Array.isArray(prepared))
      fail("InvalidHookResult", "Provider request body must be an object");
    if (prepared.model !== this.ref.modelId || prepared.stream !== true)
      fail(
        UNSUPPORTED_OPTION,
        "Provider request cannot change the model or disable streaming",
      );
    if (structured && !isDeepStrictEqual(outputPart(prepared, api), outputPart(snapshot, api)))
      fail(UNSUPPORTED_OPTION, OUTPUT_CHANGED_MESSAGE);
    // Native OpenRouter routing may use a body field named provider; it is not
    // the SDK client's workload-identity provider option at this boundary.
    for (const key of [
      ...clientKeys.filter((key) => key !== "provider"),
      "connectionId",
      "api",
    ])
      if (key in prepared)
        fail(UNSUPPORTED_OPTION, key + " belongs to the provider connection");
    validateLoopOptions(prepared, api);
    return prepared;
  }
  validate(request: ModelRequest): void {
    try {
      validateRequest(request, this.ref, OPENAI_API.RESPONSES);
      this.outputBody(request, OPENAI_API.RESPONSES);
      encodeInput(request, this.connection);
    } catch (error) {
      errorInfo(error, { source: "beavory", ...this.ref });
      throw error;
    }
  }
  async *stream(
    request: ModelRequest,
    context: ModelCallContext,
  ): AsyncIterable<ModelChunk> {
    this.validate(request);
    context.signal.throwIfAborted();
    try {
      const body = await this.prepareBody(
        {
          ...request.options,
          model: this.ref.modelId,
          ...(request.instructions.sections.some(
            (section) => section.content.length > 0,
          )
            ? {
              instructions: request.instructions.sections
                .map((s) => s.content)
                .join("\n\n"),
            }
            : {}),
          input: encodeInput(request, this.connection),
          ...(request.tools.length
            ? {
              tools: request.tools.map((t) => ({
                type: "function" as const,
                name: t.name,
                description: t.description,
                parameters: t.inputSchema,
                strict: false,
              })),
            }
            : {}),
          stream: true,
          ...this.outputBody(request, OPENAI_API.RESPONSES),
        },
        OPENAI_API.RESPONSES,
        context,
        request.output !== undefined,
      );
      const stream = await this.client.responses.create(
        body as unknown as ResponseCreateParamsStreaming,
        { signal: context.signal },
      );
      const parts = new Parts(this.ref, context);
      let terminal = false;
      for await (const event of stream) {
        context.signal.throwIfAborted();
        switch (event.type) {
          case "response.created":
            parts.identify(event.response.id);
            break;
          case "response.content_part.added":
            if (
              event.part.type === "output_text" ||
              event.part.type === "refusal"
            )
              yield* parts.start(
                "text",
                event.item_id + ":" + event.content_index,
                "provider",
              );
            break;
          case "response.reasoning_summary_part.added":
            yield* parts.start(
              "reasoning",
              event.item_id + ":summary:" + event.summary_index,
              "provider",
            );
            break;
          case "response.output_item.added":
            if (event.item.type === "function_call") {
              yield* parts.start(
                "tool.call",
                event.item.id ?? event.item.call_id,
                "provider",
                functionIdentity(this.ref, event.item.call_id, event.item.name),
              );
            }
            break;
          case "response.output_text.delta":
            yield* parts.delta(
              "text",
              event.item_id + ":" + event.content_index,
              event.delta,
            );
            break;
          case "response.refusal.delta":
            yield* parts.delta(
              "text",
              event.item_id + ":" + event.content_index,
              event.delta,
            );
            break;
          case "response.reasoning_summary_text.delta":
            yield* parts.delta(
              "reasoning",
              event.item_id + ":summary:" + event.summary_index,
              event.delta,
            );
            break;
          // Open models give their reasoning itself, OpenAI's own only a summary.
          case "response.reasoning_text.delta":
            yield* parts.delta(
              "reasoning",
              event.item_id + ":" + event.content_index,
              event.delta,
            );
            break;
          case "response.reasoning_text.done":
            yield* parts.end(
              "reasoning",
              event.item_id + ":" + event.content_index,
              event.text,
            );
            break;
          case "response.content_part.done":
            if (
              event.part.type === "output_text" ||
              event.part.type === "refusal"
            )
              yield* parts.end(
                "text",
                event.item_id + ":" + event.content_index,
                event.part.type === "output_text"
                  ? event.part.text
                  : event.part.refusal,
              );
            break;
          case "response.reasoning_summary_part.done":
            yield* parts.end(
              "reasoning",
              event.item_id + ":summary:" + event.summary_index,
              event.part.text,
            );
            break;
          case "response.output_item.done":
            if (event.item.type === "function_call")
              yield* parts.end(
                "tool.call",
                event.item.id ?? event.item.call_id,
                {
                  ...functionIdentity(
                    this.ref,
                    event.item.call_id,
                    event.item.name,
                  ),
                  arguments: functionArguments(event.item.arguments, this.ref),
                },
              );
            break;
          case "response.completed": {
            terminal = true;
            const normalized = usage(event.response.usage);
            for (const item of event.response.output) {
              if (item.type === "message") {
                for (const [index, content] of item.content.entries())
                  if (
                    content.type === "output_text" ||
                    content.type === "refusal"
                  )
                    yield* parts.end(
                      "text",
                      item.id + ":" + index,
                      content.type === "output_text"
                        ? content.text
                        : content.refusal,
                      "observed",
                    );
              } else if (item.type === "reasoning") {
                for (const [index, content] of (item.content ?? []).entries())
                  yield* parts.end(
                    "reasoning",
                    item.id + ":" + index,
                    content.text,
                    "observed",
                  );
                for (const [index, content] of (item.summary ?? []).entries())
                  yield* parts.end(
                    "reasoning",
                    item.id + ":summary:" + index,
                    content.text,
                    "observed",
                  );
              } else if (item.type === "function_call") {
                yield* parts.end(
                  "tool.call",
                  item.id ?? item.call_id,
                  {
                    ...functionIdentity(this.ref, item.call_id, item.name),
                    arguments: functionArguments(item.arguments, this.ref),
                  },
                  "observed",
                );
              }
            }
            yield { type: "usage", usage: normalized };
            if (request.output)
              for (const item of event.response.output)
                if (item.type === "message")
                  for (const content of item.content)
                    if (content.type === "refusal")
                      throw responseError(
                        this.ref,
                        REFUSAL_MESSAGE + content.refusal,
                        PROVIDER_REFUSAL,
                      );
            yield {
              type: "response",
              response: {
                message: MessageCodec.encode(
                  decodeOutput(
                    event.response.output,
                    this.ref,
                    parts.messageId,
                    this.connection,
                  ),
                ),
                usage: normalized,
                finishReason: "completed",
                providerRequestId: event.response.id,
              },
            };
            break;
          }
          case "response.incomplete":
          case "response.failed":
            yield { type: "usage", usage: usage(event.response.usage) };
            throw responseError(
              this.ref,
              event.response.error?.message ??
              (event.response.incomplete_details?.reason
                ? `OpenAI response did not complete: ${event.response.incomplete_details.reason}`
                : "OpenAI response did not complete"),
              event.response.error?.code ?? PROVIDER_INCOMPLETE,
            );
          case "error":
            throw responseError(
              this.ref,
              event.message,
              event.code ?? "ProviderError",
            );
        }
      }
      if (!terminal)
        throw responseError(
          this.ref,
          "OpenAI stream ended before completion",
          PROVIDER_INCOMPLETE,
        );
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason;
      markConnectionRetryable(error);
      errorInfo(error, {
        source: error instanceof OpenAIError ? "provider" : "beavory",
        ...this.ref,
      });
      throw error;
    }
  }
}
