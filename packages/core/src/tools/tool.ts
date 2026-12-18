import type { z } from "zod";
import { fail, requireId } from "../errors.js";
import {
  assertJson,
  hasUnstorableText,
  immutable,
  type JsonObject,
  type JsonValue,
} from "../helpers/json.js";
import { ToolMessage, withWellFormedText } from "../messages/message.js";
import type { TrackedServices } from "../engine/tracked-effects.js";
import { ToolSuspension } from "./suspension.js";
import { canonicalJson } from "../state/commit.js";
import { jsonSchema } from "./json-schema.js";
export { ToolSuspension } from "./suspension.js";

const DEFAULT_RETRY_DELAY_MS = 250;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const INVALID_CONFIGURATION = "InvalidConfiguration";
const INVALID_TOOL_RESULT = "InvalidToolResult";
// Each wrapper a Tool builds maps to the definition function it wraps (undefined for a responseSchema-only resume),
// so a Tool built from a spread of another Tool (an alias) wraps the raw functions, not the wrappers.
const RAW_FUNCTIONS = new WeakMap<object, unknown>();
const raw = <F>(fn: F): F => (RAW_FUNCTIONS.has(fn as object) ? RAW_FUNCTIONS.get(fn as object) : fn) as F;

export type ToolOutput = JsonValue | ToolMessage;
export type ToolResult = ToolOutput | ToolSuspension;
type ToolReturn = ToolResult | Promise<ToolResult>;
type Normalized<T> = T extends ToolSuspension ? ToolSuspension : ToolMessage;
type SchemaReturn<T> = T | ToolSuspension | Promise<T | ToolSuspension>;
/** With an outputSchema, execute and resume return what it parses (its input type). */
type Returns<S, Otherwise> = [S] extends [z.ZodType]
  ? SchemaReturn<z.input<S>>
  : Otherwise;
export interface ToolExecutionContext extends TrackedServices {
  readonly signal: AbortSignal;
  readonly threadId: string;
  readonly streamId: string;
  readonly turnId: string;
  readonly toolExecutionId: string;
  progress(value: JsonValue): void;
  suspend(payload: JsonValue): ToolSuspension;
}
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
  }): Promise<ReconcileResult>;
}
export interface ToolRetryOptions {
  maxRetries: number;
  delayMs?: number;
}
export interface ToolDefinition<
  I,
  R = JsonValue,
  O extends ToolReturn = ToolReturn,
  S extends z.ZodType | undefined = undefined,
> {
  name: string;
  description: string;
  inputSchema: z.ZodType<I>;
  /** Validates every non-suspension result; a mismatch fails with InvalidToolResult. */
  outputSchema?: S;
  execute(input: I, context: ToolExecutionContext): Returns<S, O>;
  responseSchema?: z.ZodType<R>;
  resume?(
    response: R,
    input: I,
    context: ToolExecutionContext,
  ): Returns<S, ToolResult | Promise<ToolResult>>;
  recovery?: ToolRecovery<I>;
  retry?: ToolRetryOptions;
  /** Run alone: earlier calls of the turn finish first and later calls wait for it. */
  exclusive?: boolean;
}
export class Tool<
  I = any,
  R = any,
  O extends ToolReturn = ToolReturn,
  S extends z.ZodType | undefined = undefined,
> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType<I>;
  readonly inputJsonSchema: JsonObject;
  readonly outputSchema?: z.ZodType;
  readonly outputJsonSchema?: JsonObject;
  readonly execute: (
    input: I,
    context: ToolExecutionContext,
  ) => Promise<Normalized<Awaited<O>>>;
  readonly responseSchema?: z.ZodType<R>;
  readonly responseJsonSchema: JsonObject;
  readonly resume?: (
    response: R,
    input: I,
    context: ToolExecutionContext,
  ) => ToolResult | Promise<ToolResult>;
  readonly configurationId: string;
  readonly recovery?: ToolRecovery<I>;
  readonly retry?: Readonly<Required<ToolRetryOptions>>;
  readonly exclusive: boolean;
  constructor(definition: ToolDefinition<I, R, O, S>) {
    this.name = requireId(definition.name, "tool name");
    this.description = definition.description;
    this.inputSchema = definition.inputSchema;
    this.inputJsonSchema = jsonSchema(definition.inputSchema, "input");
    const outputSchema = definition.outputSchema;
    this.outputSchema = outputSchema;
    this.outputJsonSchema = outputSchema && jsonSchema(outputSchema, "output");
    this.responseSchema = definition.responseSchema;
    this.responseJsonSchema = definition.responseSchema
      ? jsonSchema(definition.responseSchema, "input")
      : {};
    const check = (result: unknown) => this.checkResult(result);
    const resume = (definition.resume && raw(definition.resume)) as Tool<I, R>["resume"];
    // A resume response without a resume function is the result, so it is checked too. Only a tool with resume or
    // responseSchema gets the wrapper, so an outputSchema alone does not make a tool look resumable.
    this.resume = outputSchema && (resume || definition.responseSchema)
      ? async (response, input, context) =>
          (await check(
            resume ? await resume(response, input, context) : response,
          )) as ToolResult
      : resume;
    if (this.resume !== resume) RAW_FUNCTIONS.set(this.resume!, resume);
    this.configurationId = canonicalJson(
      definition.responseSchema || resume
        ? {
            input: this.inputJsonSchema,
            response: this.responseJsonSchema,
            resume: !!resume,
          }
        : this.inputJsonSchema,
    );
    const execute = raw(definition.execute);
    this.execute = async (input, context) => {
      const result = await check(await execute(input, context));
      return (
        result instanceof ToolSuspension
          ? result
          : normalizeToolOutput(result as ToolOutput)
      ) as Normalized<Awaited<O>>;
    };
    RAW_FUNCTIONS.set(this.execute, execute);
    this.recovery = definition.recovery;
    if (definition.exclusive !== undefined && typeof definition.exclusive !== "boolean")
      fail(INVALID_CONFIGURATION, "Tool exclusive must be a boolean");
    this.exclusive = definition.exclusive ?? false;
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
  /** The parsed result under outputSchema (a suspension passes); the result itself without one. Also checks a resume response that is the result. */
  async checkResult(result: unknown): Promise<ToolResult> {
    return (this.outputSchema ? await checkOutput(this.name, this.outputSchema, result) : result) as ToolResult;
  }
}
export function defineTool<
  I,
  R = JsonValue,
  O extends ToolReturn = ToolReturn,
  S extends z.ZodType | undefined = undefined,
>(definition: ToolDefinition<I, R, O, S>): Tool<I, R, O, S> {
  return new Tool(definition);
}
/** Parse a non-suspension result; issues name paths and expectations, never received values. */
async function checkOutput(name: string, schema: z.ZodType, result: unknown) {
  if (result instanceof ToolSuspension) return result;
  const parsed =
    result instanceof ToolMessage ? undefined : await schema.safeParseAsync(result);
  if (parsed?.success) return parsed.data;
  const issues = parsed
    ? parsed.error.issues
        .map(
          (issue) =>
            (issuePath(schema, issue.path) || "result") +
            ": " +
            ("expected" in issue ? "expected " + issue.expected : issue.code),
        )
        .join("; ")
    : "result: expected a value, not a ToolMessage";
  fail(
    INVALID_TOOL_RESULT,
    `Tool ${name} returned a result that does not match its outputSchema: ${issues}`,
  );
}
type SchemaDef = { type: string } & Record<string, unknown>;
const HIDDEN_SEGMENT = "*";
// Schema kinds that wrap one inner schema without adding a path segment.
const INNER_SCHEMA = { optional: "innerType", nullable: "innerType", default: "innerType", prefault: "innerType", catch: "innerType", readonly: "innerType", nonoptional: "innerType", success: "innerType" } as const;
const defOf = (schema: unknown) => (schema as { _zod?: { def?: SchemaDef } })?._zod?.def;

/** The object, array, tuple, record and map schemas a value at this position may be checked against. */
function containers(schemas: readonly unknown[]): SchemaDef[] {
  const found: SchemaDef[] = [];
  const seen = new Set<unknown>();
  const visit = (schema: unknown): void => {
    const def = defOf(schema);
    if (!def || seen.has(schema)) return;
    seen.add(schema);
    if (def.type in INNER_SCHEMA) visit(def[INNER_SCHEMA[def.type as keyof typeof INNER_SCHEMA]]);
    else if (def.type === "pipe") (visit(def.in), visit(def.out));
    else if (def.type === "lazy") visit((def.getter as () => unknown)());
    else if (def.type === "union") (def.options as unknown[]).forEach(visit);
    else if (def.type === "intersection") (visit(def.left), visit(def.right));
    else found.push(def);
  };
  schemas.forEach(visit);
  return found;
}

/** An issue path with schema field names and array indexes; keys taken from the data (record, map, catchall) become "*". */
function issuePath(schema: z.ZodType, path: readonly PropertyKey[]): string {
  let current: unknown[] = [schema];
  return path
    .map((segment) => {
      const next: unknown[] = [];
      let named = false;
      for (const def of containers(current)) {
        const shape = def.shape as Record<string, unknown> | undefined;
        if (def.type === "object" && typeof segment === "string" && shape && Object.hasOwn(shape, segment)) {
          next.push(shape[segment]);
          named = true;
        } else if (def.type === "object" && def.catchall) next.push(def.catchall);
        else if ((def.type === "array" || def.type === "tuple") && typeof segment === "number") {
          next.push(def.type === "array" ? def.element : ((def.items as unknown[])[segment] ?? def.rest));
          named = true;
        } else if (def.type === "record" || def.type === "map") next.push(def.valueType);
      }
      current = next;
      return named ? String(segment) : HIDDEN_SEGMENT;
    })
    .join(".");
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
