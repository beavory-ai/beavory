import { TRIAL } from "../engine/trial-symbol.js";
import type { z } from "zod";
import { fail, requireId } from "../errors.js";
import {
  assertJson,
  hasUnstorableText,
  type JsonObject,
  type JsonValue,
} from "../helpers/json.js";
import { DATA_TARGET, invalid, parseData, parseDataAsync, parsePayload } from "../helpers/schema-data.js";
import { ToolMessage, withWellFormedText } from "../messages/message.js";
import type { TrackedServices } from "../engine/tracked-effects.js";
import { ToolSuspension } from "./suspension.js";
import { canonicalJson } from "../state/commit.js";
import type { Scope } from "../state/schema.js";
import { jsonSchema } from "./json-schema.js";
export { ToolSuspension } from "./suspension.js";

const DEFAULT_RETRY_DELAY_MS = 250;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const INVALID_CONFIGURATION = "InvalidConfiguration";
const NO_PROGRESS_SCHEMA_ISSUE = "no progressSchema is declared, so there is no progress";
const NO_CONTEXT_SCHEMA_ISSUE = "no contextSchema is declared, so there is no context";
const NO_RESPONSE_SCHEMA_MESSAGE = "Tool suspend requires a responseSchema: a tool without one is not resumable";
const INVALID_TOOL_RESULT = "InvalidToolResult";
// Each wrapper a Tool builds maps to the definition function it wraps (undefined for a responseSchema-only resume),
// so a Tool built from a spread of another Tool (an alias) wraps the raw functions, not the wrappers.
const RAW_FUNCTIONS = new WeakMap<object, unknown>();
const raw = <F>(fn: F): F => (RAW_FUNCTIONS.has(fn as object) ? RAW_FUNCTIONS.get(fn as object) : fn) as F;

export type ToolOutput = JsonValue | ToolMessage;
export type ToolResult = ToolOutput | ToolSuspension;
type ToolReturn = ToolResult | Promise<ToolResult>;
/** @internal What the execute and resume wrappers return: the message for the model and the validated value it came from (null for a ToolMessage result). */
export type ToolCompletion = ToolSuspension | { message: ToolMessage; output: JsonValue | null };
type SchemaReturn<T> = T | ToolSuspension | Promise<T | ToolSuspension>;
/** With an outputSchema, execute and resume return what it parses (its input type). */
type Returns<S, Otherwise> = [S] extends [z.ZodType]
  ? SchemaReturn<z.input<S>>
  : Otherwise;
/** What every tool execution receives, before the parts a tool's schemas type. */
interface ToolCallContext extends TrackedServices {
  readonly signal: AbortSignal;
  readonly threadId: string;
  readonly streamId: string;
  readonly turnId: string;
  readonly toolExecutionId: string;
}
/** The untyped `progress` and `suspend` a plugin handling any tool sees (see ToolExecutionContext). */
export interface ToolRunContext extends ToolCallContext {
  progress(value: JsonValue): void;
  suspend(payload?: JsonValue): ToolSuspension;
}
/**
 * A tool's context typed from its schemas: `context` with contextSchema `C`, `progress` only with progressSchema `P`,
 * and `suspend` only with responseSchema `R`: `suspend(payload)` with payloadSchema `Y`, `suspend()` without.
 * Without `P`, `Y` and `R` given, the untyped `progress` and `suspend` plugins handle.
 */
export type ToolExecutionContext<C = undefined, P = unknown, Y = unknown, R = unknown> = ToolCallContext
  & ([C] extends [z.ZodType] ? { readonly context: z.output<C> } : unknown)
  & (unknown extends P ? Pick<ToolRunContext, "progress"> : [P] extends [z.ZodType] ? { progress(value: z.input<P>): void } : unknown)
  & (unknown extends R
    ? Pick<ToolRunContext, "suspend">
    : [R] extends [z.ZodType]
    ? [Y] extends [z.ZodType] ? { suspend(payload: z.input<Y>): ToolSuspension } : { suspend(): ToolSuspension }
    : unknown);
/** A schema's output, `Otherwise` without a schema. */
export type SchemaOutput<S, Otherwise> = [S] extends [z.ZodType] ? z.output<S> : Otherwise;
export type ReconcileResult =
  | { status: "completed"; output: ToolOutput }
  | { status: "safeToRetry" }
  | { status: "unknown" };
export interface ToolRecovery<I> {
  idempotencyKey(input: I, identity: { id: string }): string;
  reconcile(operation: {
    id: string;
    input: I;
    key: string;
    /** The scope of the Session or run that made the call, such as its user; `{}` without one. */
    scope: Scope;
  }): Promise<ReconcileResult>;
}
export interface ToolRetryOptions {
  maxRetries: number;
  delayMs?: number;
}
/** `R`, `S`, `C`, `P` and `Y` are the response, output, context, progress and payload schemas (`undefined` when not declared). */
export interface ToolDefinition<
  I,
  R extends z.ZodType | undefined = undefined,
  O extends ToolReturn = ToolReturn,
  S extends z.ZodType | undefined = undefined,
  C extends z.ZodType | undefined = undefined,
  P extends z.ZodType | undefined = undefined,
  Y extends z.ZodType | undefined = undefined,
> {
  name: string;
  description: string;
  inputSchema: z.ZodType<I>;
  /** Parses the Agent's execution context for this tool; a mismatch fails at admission. */
  contextSchema?: C;
  /** Validates every non-suspension result; a mismatch fails with InvalidData (target "toolOutput"). */
  outputSchema?: S;
  execute(input: I, context: ToolExecutionContext<C, P, Y, R>): Returns<S, O>;
  /** Validates each `progress` value; `progress` exists only on a tool that declares it. */
  progressSchema?: P;
  /** Validates the payload given to `suspend`; without it `suspend()` takes no payload and stores null. */
  payloadSchema?: Y;
  /** Validates the answer given to a resumed call; required with `resume` and to suspend at all. */
  responseSchema?: R;
  resume?(
    response: SchemaOutput<R, JsonValue>,
    input: I,
    context: ToolExecutionContext<C, P, Y, R>,
  ): Returns<S, ToolResult | Promise<ToolResult>>;
  recovery?: ToolRecovery<I>;
  retry?: ToolRetryOptions;
  /** Run alone: earlier calls of the turn finish first and later calls wait for it. */
  exclusive?: boolean;
}
export class Tool<
  I = any,
  R extends z.ZodType | undefined = any,
  O extends ToolReturn = ToolReturn,
  S extends z.ZodType | undefined = undefined,
  C extends z.ZodType | undefined = undefined,
  P extends z.ZodType | undefined = undefined,
  Y extends z.ZodType | undefined = undefined,
> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType<I>;
  readonly inputJsonSchema: JsonObject;
  readonly contextSchema?: z.ZodType;
  readonly contextJsonSchema?: JsonObject;
  readonly outputSchema?: z.ZodType;
  readonly outputJsonSchema?: JsonObject;
  readonly execute: (
    input: I,
    context: ToolExecutionContext,
  ) => Promise<ToolSuspension | { message: ToolMessage; output: JsonValue | null }>;
  readonly progressSchema?: z.ZodType;
  readonly progressJsonSchema?: JsonObject;
  readonly payloadSchema?: z.ZodType;
  readonly payloadJsonSchema?: JsonObject;
  readonly responseSchema?: z.ZodType;
  readonly responseJsonSchema: JsonObject;
  readonly resume?: (
    response: SchemaOutput<R, JsonValue>,
    input: I,
    context: ToolExecutionContext,
  ) => Promise<ToolSuspension | { message: ToolMessage; output: JsonValue | null }>;
  readonly configurationId: string;
  readonly recovery?: ToolRecovery<I>;
  readonly retry?: Readonly<Required<ToolRetryOptions>>;
  readonly exclusive: boolean;
  constructor(definition: ToolDefinition<I, R, O, S, C, P, Y>) {
    this.name = requireId(definition.name, "tool name");
    this.description = definition.description;
    this.inputSchema = definition.inputSchema;
    this.inputJsonSchema = jsonSchema(definition.inputSchema, "input");
    this.contextSchema = definition.contextSchema;
    this.contextJsonSchema = definition.contextSchema && jsonSchema(definition.contextSchema, "input");
    const outputSchema = definition.outputSchema;
    this.outputSchema = outputSchema;
    this.outputJsonSchema = outputSchema && jsonSchema(outputSchema, "output");
    this.progressSchema = definition.progressSchema;
    this.progressJsonSchema = definition.progressSchema && jsonSchema(definition.progressSchema, "input");
    this.payloadSchema = definition.payloadSchema;
    this.payloadJsonSchema = definition.payloadSchema && jsonSchema(definition.payloadSchema, "input");
    if (definition.resume && !definition.responseSchema)
      fail(INVALID_CONFIGURATION, "Tool resume requires a responseSchema");
    this.responseSchema = definition.responseSchema;
    this.responseJsonSchema = definition.responseSchema
      ? jsonSchema(definition.responseSchema, "input")
      : {};
    const check = (result: unknown) => this.checkResult(result);
    const resume = (definition.resume && raw(definition.resume)) as
      | ((response: SchemaOutput<R, JsonValue>, input: I, context: ToolExecutionContext) => ToolResult | Promise<ToolResult>)
      | undefined;
    // A resume response without a resume function is the result, so it is checked too. Only a tool with resume or
    // responseSchema gets the wrapper, so an outputSchema alone does not make a tool look resumable.
    this.resume = resume || definition.responseSchema
      ? async (response, input, context) =>
        completion(await check(resume ? await resume(response, input, context) : response))
      : undefined;
    if (this.resume) RAW_FUNCTIONS.set(this.resume, resume);
    this.configurationId = canonicalJson(
      definition.responseSchema || resume || this.payloadJsonSchema
        ? {
          input: this.inputJsonSchema,
          response: this.responseJsonSchema,
          resume: !!resume,
          ...(this.payloadJsonSchema ? { payload: this.payloadJsonSchema } : {}),
        }
        : this.inputJsonSchema,
    );
    // The engine hands every function the untyped context; it holds `context` and `progress` exactly when their schemas are set.
    const execute = raw(definition.execute) as unknown as (input: I, context: ToolExecutionContext) => Returns<S, O>;
    this.execute = async (input, context) => {
      return completion(await check(await execute(input, context)));
    };
    RAW_FUNCTIONS.set(this.execute, execute);
    this.recovery = definition.recovery;
    if (definition.exclusive !== undefined && typeof definition.exclusive !== "boolean")
      fail(INVALID_CONFIGURATION, "Tool exclusive must be a boolean");
    this.exclusive = definition.exclusive ?? false;
    // Kept when an Agent gives the tool another name.
    if (TRIAL in definition) Object.assign(this, { [TRIAL]: definition[TRIAL] });
    if (definition.retry !== undefined) {
      const retry = definition.retry;
      if (typeof retry !== "object" || retry === null)
        fail(INVALID_CONFIGURATION, "Tool retry must be an object");
      const { maxRetries, delayMs = DEFAULT_RETRY_DELAY_MS } = retry;
      if (!Number.isSafeInteger(maxRetries) || maxRetries < 0)
        fail(INVALID_CONFIGURATION, "Tool retry maxRetries must be a non-negative safe integer");
      if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > MAX_TIMER_DELAY_MS)
        fail(INVALID_CONFIGURATION, "Tool retry delayMs must be within the timer range");
      this.retry = Object.freeze({ maxRetries, delayMs });
    }
  }
  /** This tool's view of an execution context, parsed by its contextSchema; every tool start goes through this. Throws InvalidData (target "context"). */
  checkContext(value: unknown): unknown {
    if (!this.contextSchema) invalid(DATA_TARGET.CONTEXT, [NO_CONTEXT_SCHEMA_ISSUE], { tool: this.name });
    return parseData(this.contextSchema, value, DATA_TARGET.CONTEXT, { tool: this.name });
  }
  /** The parsed progress value; every `progress` call goes through this. Throws InvalidData (target "progress"). */
  checkProgress(value: unknown): JsonValue {
    if (!this.progressSchema) invalid(DATA_TARGET.PROGRESS, [NO_PROGRESS_SCHEMA_ISSUE], { tool: this.name });
    return parseData(this.progressSchema, value, DATA_TARGET.PROGRESS, { tool: this.name }) as JsonValue;
  }
  /**
   * The parsed suspend payload, or null for no payload without a payloadSchema; anything else throws InvalidData
   * (target "payload"). A tool without a responseSchema cannot suspend: InvalidConfiguration.
   */
  checkPayload(value: unknown): JsonValue {
    // A suspension without a responseSchema could never be answered.
    if (!this.responseSchema) fail(INVALID_CONFIGURATION, NO_RESPONSE_SCHEMA_MESSAGE);
    return parsePayload(this.payloadSchema, value, { tool: this.name });
  }
  /** The parsed result under outputSchema (a suspension passes); the result itself without one. Also checks a resume response that is the result. */
  async checkResult(result: unknown): Promise<ToolResult> {
    return (this.outputSchema ? await checkOutput(this.name, this.outputSchema, result) : result) as ToolResult;
  }
}
/**
 * Plugin packages declare the tools they register here, by name, so typed Agents list them in state, events and
 * interrupts: `declare module "@beavory/core" { interface ToolMap { search: typeof search } }`.
 */
export interface ToolMap { }
export function createTool<
  I,
  R extends z.ZodType | undefined = undefined,
  O extends ToolReturn = ToolReturn,
  S extends z.ZodType | undefined = undefined,
  C extends z.ZodType | undefined = undefined,
  P extends z.ZodType | undefined = undefined,
  Y extends z.ZodType | undefined = undefined,
>(definition: ToolDefinition<I, R, O, S, C, P, Y>): Tool<I, R, O, S, C, P, Y> {
  return new Tool(definition);
}
/** Parse a non-suspension result; issues name paths and expectations, never received values. */
async function checkOutput(name: string, schema: z.ZodType, result: unknown) {
  if (result instanceof ToolSuspension) return result;
  if (result instanceof ToolMessage)
    invalid(DATA_TARGET.TOOL_OUTPUT, ["result: expected a value, not a ToolMessage"], { tool: name });
  return parseDataAsync(schema, result, DATA_TARGET.TOOL_OUTPUT, { tool: name });
}
/** @internal A checked result as the message for the model plus the value it carries. */
export function completion(result: ToolOutput, toolCallId?: string): Exclude<ToolCompletion, ToolSuspension>;
/** @internal */
export function completion(result: ToolResult, toolCallId?: string): ToolCompletion;
export function completion(result: ToolResult, toolCallId?: string): ToolCompletion {
  if (result instanceof ToolSuspension) return result;
  const message = normalizeToolOutput(result, toolCallId);
  if (result instanceof ToolMessage) return { message, output: null };
  // Read back from the message so text has its lone surrogates replaced like the message itself.
  const part = message.content[0]!;
  return { message, output: "text" in part ? part.text : (part as { data: JsonValue }).data };
}
/** @internal Normalize developer results and bind runtime correlation. */
export function normalizeToolOutput(
  value: ToolOutput,
  toolCallId?: string,
): ToolMessage {
  if (!(value instanceof ToolMessage)) {
    if (value === undefined)
      fail(INVALID_TOOL_RESULT, "Tool execute must return a result");
    assertJson(value);
    value = new ToolMessage(
      typeof value === "string" ? value : [{ type: "data", data: value }],
    );
  }
  const content = withWellFormedText(value).content;
  // Rejected here so unstorable data fails the tool that returned it, not a later commit.
  if (hasUnstorableText([content, value.metadata, value.providerState]))
    fail(INVALID_TOOL_RESULT, "Tool result must not contain U+0000 or lone surrogates");
  if (
    content === value.content &&
    (toolCallId === undefined || value.toolCallId === toolCallId)
  )
    return value;
  if (
    toolCallId !== undefined &&
    value.toolCallId !== undefined &&
    value.toolCallId !== toolCallId
  )
    fail("InvalidMessage", "Tool result belongs to a different tool call");
  return new ToolMessage(content, {
    id: value.id,
    metadata: value.metadata,
    providerState: value.providerState,
    toolCallId: toolCallId ?? value.toolCallId,
  });
}
