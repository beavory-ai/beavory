import type {
  ModelAdapter,
  ModelCallContext,
  ModelChunk,
  ModelRef,
  ModelRequest,
  ModelResponse,
} from "../models/contract.js";
import type { ContentPart } from "../messages/parts.js";
import { AssistantMessage } from "../messages/message.js";
import { MessageCodec } from "../messages/codec.js";
import { assertJson, immutable, type JsonObject } from "../helpers/json.js";
import { normalizeUsage, tokenMetrics, type TokenCounts } from "../trace/usage.js";
import { BeavoryError } from "../errors.js";

const MOCK_PROVIDER_ID = "mock";
const MOCK_MODEL_ID = "mock-model";
const TOOL_CALL_FINISH = "tool_calls";
const STOP_FINISH = "stop";
const ERROR_CODE = {
  INVALID_CONFIGURATION: "InvalidConfiguration",
  MODEL_CONTEXT_INCOMPATIBLE: "ModelContextIncompatible",
  PROVIDER_ERROR: "ProviderError",
  CANCELLED: "Cancelled",
} as const;
const SCRIPT_KEYS: ReadonlySet<string> = new Set([
  "text",
  "reasoning",
  "toolCalls",
  "finishReason",
  "usage",
  "response",
  "chunks",
  "error",
  "gate",
]);
const GENERATED_KEYS = ["text", "reasoning", "toolCalls", "finishReason"] as const;
// Fields of a completed answer, which a call that throws `error` never gives.
const COMPLETED_KEYS = ["response", "finishReason", "usage"] as const;
const TOOL_CALL_KEYS: ReadonlySet<string> = new Set(["name", "input"]);
const TOKEN_METRICS: ReadonlySet<string> = new Set(tokenMetrics);

export interface MockToolCall {
  name: string;
  input: JsonObject;
}
/** One model call. */
export interface MockModelScript {
  /** Assistant text; an array streams one `text.delta` per entry and the text is their join. */
  text?: string | readonly string[];
  /** Reasoning text, streamed like `text`, placed before the text part. */
  reasoning?: string | readonly string[];
  /** Tool calls placed after the text; ids are `call-<call index>-<call position>`, both 0-based. */
  toolCalls?: readonly MockToolCall[];
  /** Default `"tool_calls"` when `toolCalls` is non-empty, otherwise `"stop"`. */
  finishReason?: string;
  usage?: Partial<TokenCounts>;
  /** Low level: answer with this exact response; excludes text, reasoning, toolCalls and finishReason. */
  response?: ModelResponse;
  /** Low level: stream these chunks instead of the generated part events. */
  chunks?: readonly ModelChunk[];
  /**
   * Thrown after `chunks`, or after the started `reasoning`, `text` and `toolCalls` parts (start and deltas, no end),
   * to test a provider that fails mid-answer; excludes response, finishReason and usage.
   */
  error?: Error;
  /** Awaited before answering; aborting the call while waiting throws `Cancelled`. */
  gate?: Promise<void>;
}

function invalid(message: string): never {
  throw new BeavoryError(ERROR_CODE.INVALID_CONFIGURATION, message);
}
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function checkText(value: unknown, field: string, at: string): void {
  if (
    value !== undefined &&
    typeof value !== "string" &&
    !(Array.isArray(value) && value.every((item) => typeof item === "string"))
  )
    invalid(`${at}.${field} must be a string or an array of strings`);
}
function checkScript(script: unknown, index: number): void {
  const at = `scripts[${index}]`;
  if (!isObject(script)) invalid(`${at} must be an object`);
  for (const key of Object.keys(script))
    if (!SCRIPT_KEYS.has(key)) invalid(`${at} has an unknown key ${key}`);
  if (script.response !== undefined)
    for (const key of GENERATED_KEYS)
      if (script[key] !== undefined) invalid(`${at} cannot combine response with ${key}`);
  if (script.error !== undefined)
    for (const key of COMPLETED_KEYS)
      if (script[key] !== undefined) invalid(`${at} cannot combine error with ${key}`);
  checkText(script.text, "text", at);
  checkText(script.reasoning, "reasoning", at);
  if (script.finishReason !== undefined && typeof script.finishReason !== "string")
    invalid(`${at}.finishReason must be a string`);
  if (script.usage !== undefined) {
    const usage = script.usage;
    // Same rules as the runtime: known token metrics, each null or a nonnegative integer.
    try {
      if (!isObject(usage) || Object.keys(usage).some((key) => !TOKEN_METRICS.has(key))) throw new TypeError();
      normalizeUsage(usage);
    } catch {
      invalid(`${at}.usage must hold only ${tokenMetrics.join(", ")}, each null or a nonnegative integer`);
    }
  }
  if (script.error !== undefined && !(script.error instanceof Error)) invalid(`${at}.error must be an Error`);
  if (script.gate !== undefined && typeof (script.gate as { then?: unknown } | null)?.then !== "function")
    invalid(`${at}.gate must be a promise`);
  if (script.chunks !== undefined && !Array.isArray(script.chunks)) invalid(`${at}.chunks must be an array`);
  if (script.response !== undefined && !isObject(script.response)) invalid(`${at}.response must be an object`);
  if (script.toolCalls === undefined) return;
  if (!Array.isArray(script.toolCalls)) invalid(`${at}.toolCalls must be an array`);
  for (const [position, call] of script.toolCalls.entries()) {
    const callAt = `${at}.toolCalls[${position}]`;
    if (!isObject(call)) invalid(`${callAt} must be an object`);
    for (const key of Object.keys(call))
      if (!TOOL_CALL_KEYS.has(key)) invalid(`${callAt} has an unknown key ${key}`);
    if (typeof call.name !== "string" || call.name === "")
      invalid(`${callAt}.name must be a nonempty string`);
    try {
      if (!isObject(call.input)) throw new TypeError();
      assertJson(call.input);
    } catch {
      invalid(`${callAt}.input must be a plain JSON object`);
    }
  }
}
function deltasOf(value: string | readonly string[]): readonly string[] {
  if (typeof value !== "string") return value;
  return value ? [value] : [];
}
function joined(value: string | readonly string[]): string {
  return typeof value === "string" ? value : value.join("");
}

/** A `ModelAdapter` for tests: model call number *n* plays `scripts[n]`. */
export class MockModel implements ModelAdapter {
  readonly ref: ModelRef = { providerId: MOCK_PROVIDER_ID, modelId: MOCK_MODEL_ID };
  readonly calls: ModelRequest[] = [];
  private readonly scripts: readonly MockModelScript[];
  constructor(scripts: readonly MockModelScript[]) {
    if (!Array.isArray(scripts)) invalid("scripts must be an array");
    this.scripts = [...scripts];
    this.scripts.forEach(checkScript);
  }
  withModel(modelId: string): ModelAdapter {
    return {
      ref: { ...this.ref, modelId },
      validate: this.validate.bind(this),
      stream: this.stream.bind(this),
    };
  }
  validate(request: ModelRequest): void {
    if (request.model.providerId !== this.ref.providerId)
      throw new BeavoryError(ERROR_CODE.MODEL_CONTEXT_INCOMPATIBLE, "Wrong provider");
  }
  async *stream(
    request: ModelRequest,
    context: ModelCallContext,
  ): AsyncIterable<ModelChunk> {
    this.validate(request);
    const index = this.calls.length;
    this.calls.push(immutable(request));
    const script = this.scripts[index];
    if (!script) throw new BeavoryError(ERROR_CODE.PROVIDER_ERROR, "No scripted response");
    if (script.gate && !context.signal.aborted) {
      let onAbort = (): void => { };
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new BeavoryError(ERROR_CODE.CANCELLED, "Cancelled"));
      });
      context.signal.addEventListener("abort", onAbort, { once: true });
      try {
        await Promise.race([script.gate, aborted]);
      } finally {
        context.signal.removeEventListener("abort", onAbort);
      }
    }
    if (context.signal.aborted) throw new BeavoryError(ERROR_CODE.CANCELLED, "Cancelled");
    if (script.chunks) for (const chunk of script.chunks) yield chunk;
    // With `error`, the generated parts stream unfinished and the call throws instead of answering.
    const partial = script.error !== undefined;
    const usage = normalizeUsage(script.usage ?? {});
    // Deltas streamed per part index; a given `response` streams none.
    const deltas: (readonly string[])[] = [];
    let response = script.response;
    if (!response) {
      const toolCalls = script.toolCalls ?? [];
      const parts: ContentPart[] = [];
      if (script.reasoning !== undefined) {
        deltas[parts.length] = deltasOf(script.reasoning);
        parts.push({ type: "reasoning", text: joined(script.reasoning) });
      }
      if (script.text !== undefined || (!partial && script.reasoning === undefined && !toolCalls.length)) {
        const text = script.text ?? "";
        deltas[parts.length] = deltasOf(text);
        parts.push({ type: "text", text: joined(text) });
      }
      for (const [position, call] of toolCalls.entries())
        parts.push({
          type: "tool-call",
          toolCallId: `call-${index}-${position}`,
          toolName: call.name,
          arguments: call.input,
        });
      response = {
        message: MessageCodec.encode(new AssistantMessage(parts)),
        usage,
        finishReason: script.finishReason ?? (toolCalls.length ? TOOL_CALL_FINISH : STOP_FINISH),
      };
    }
    if (!script.chunks)
      for (const [partIndex, part] of response.message.content.entries()) {
        if (
          part.type !== "text" &&
          part.type !== "reasoning" &&
          part.type !== "tool-call"
        )
          continue;
        const kind = part.type === "tool-call" ? "tool.call" : part.type;
        const identity = {
          messageId: response.message.id,
          partId: "part-" + partIndex,
          partIndex,
        };
        const startedAt = context.now?.() ?? new Date().toISOString();
        yield {
          type: `${kind}.start`,
          ...identity,
          startedAt,
          boundary: "observed",
          ...(part.type === "tool-call"
            ? { toolCallId: part.toolCallId, toolName: part.toolName }
            : {}),
        } as ModelChunk;
        if (part.type !== "tool-call")
          for (const delta of deltas[partIndex] ?? [])
            yield { type: `${part.type}.delta`, ...identity, delta };
        if (partial) continue;
        yield {
          type: `${kind}.end`,
          ...identity,
          startedAt,
          endedAt: context.now?.() ?? new Date().toISOString(),
          boundary: "observed",
          status: "completed",
          ...(part.type === "tool-call"
            ? {
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              arguments: part.arguments,
            }
            : { text: part.text }),
        } as ModelChunk;
      }
    if (partial) throw script.error;
    yield { type: "usage", usage: response.usage ?? usage };
    yield { type: "response", response };
  }
}
