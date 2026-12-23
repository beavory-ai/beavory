import { z } from "zod";
import { immutable, type JsonObject, type JsonValue } from "../helpers/json.js";
import { DATA_TARGET, checkJson, formatIssues } from "../helpers/schema-data.js";
import type { Instruction } from "../instructions/instruction.js";
import { MessageCodec } from "../messages/codec.js";
import { HumanMessage, type MessageData } from "../messages/message.js";
import type { ModelOutputFormat } from "../models/contract.js";
import { providerCall, selectAdapter } from "../models/stream.js";
import type { RegistryLease } from "../plugins/registry.js";
import { fingerprint } from "../state/commit.js";
import { OUTPUT_REPAIR_METADATA_KEY, OUTPUT_WRAPPER_KEY, STRUCTURED_OUTPUT, type ExecutionOutput, type StructuredOutputMode } from "../state/schema.js";
import { jsonSchema } from "../tools/json-schema.js";
import type { ExecutionRequest } from "./frame.js";

/** The `name` core gives every structured output request. */
const STRUCTURED_OUTPUT_NAME = "output";
// Not "value:" so it cannot be mistaken for the wrapper key in a path.
const NOT_JSON_TEXT_ISSUE = "answer: expected JSON text";
// Zod spreads an inner array's issues into one call, which overflows the stack from about 150k failing elements.
const TOO_MANY_ISSUES = "answer: too many values fail the schema";
/** V8's message for that overflow; any other RangeError, such as a transform's, is the schema's own failure. */
const STACK_OVERFLOW_MESSAGE = "Maximum call stack size exceeded";
/** Issues listed back to the model (and in InvalidData); the rest are counted in one line. */
const MAX_REPAIR_ISSUES = 20;
// Issues are reported by path and expectation only, so no message is built: Zod's default one for a failed enum joins every value, once per failing element.
const NO_ISSUE_MESSAGE = () => "";
/** Allowed values a listed enum issue names, each cut to MAX_REPAIR_VALUE_LENGTH characters, so a message stays O(MAX_REPAIR_ISSUES). */
const MAX_REPAIR_VALUES = 10;
const MAX_REPAIR_VALUE_LENGTH = 32;
const ELLIPSIS = "…";

/** What an execution stores for its outputSchema: the JSON Schema the model writes (the schema's input), whether it is wrapped as `{ value }`, and its fingerprint. */
export async function outputSpec(schema: z.ZodType): Promise<ExecutionOutput> {
  const rendered = jsonSchema(schema, "input");
  const wrapped = rendered.type !== "object";
  let sent: JsonObject = rendered;
  if (wrapped) {
    // Root-level keywords stay at the root so `$ref`s into `$defs` keep resolving; a root self-reference (`#`) now points at the inner schema.
    const { $schema, $defs, ...inner } = rendered;
    sent = immutable({
      ...($schema === undefined ? {} : { $schema }),
      type: "object",
      properties: { [OUTPUT_WRAPPER_KEY]: moveRootRefs(inner) },
      required: [OUTPUT_WRAPPER_KEY],
      additionalProperties: false,
      ...($defs === undefined ? {} : { $defs: moveRootRefs($defs) }),
    }) as JsonObject;
  }
  // The wrap is part of the fingerprint, so `z.array(X)` differs from an object that has its own `value` field.
  return { jsonSchema: sent, wrapped, fingerprint: await fingerprint({ jsonSchema: sent, wrapped }) };
}

const ROOT_REF = "#";
const WRAPPED_ROOT_REF = `#/properties/${OUTPUT_WRAPPER_KEY}`;
/** A copy of `value` whose `$ref: "#"` entries point at the wrapped schema; the input is not changed. */
function moveRootRefs(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(moveRootRefs);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
    [key, key === "$ref" && entry === ROOT_REF ? WRAPPED_ROOT_REF : moveRootRefs(entry)]));
}

/** `stream.started`/`stream.resumed`'s structuredOutput value for an execution's stored output. */
export function structuredOutputMode(output: ExecutionOutput | null): StructuredOutputMode | null {
  if (output === null) return null;
  return output.wrapped ? STRUCTURED_OUTPUT.WRAPPED : STRUCTURED_OUTPUT.OBJECT;
}

export function outputFormat(output: ExecutionOutput): ModelOutputFormat {
  return { name: STRUCTURED_OUTPUT_NAME, jsonSchema: output.jsonSchema };
}

/** Runs the adapter's validate() on the first request a new execution would send, so an adapter that cannot honor output fails before a Thread changes. */
export function checkOutputSupport(
  registry: RegistryLease,
  request: Extract<ExecutionRequest, { kind: "input" }>,
  output: ExecutionOutput,
  instructions: Instruction,
): void {
  const adapter = selectAdapter(registry, request.model, request.adapter);
  providerCall(request.model, () => adapter.validate({
    model: request.model,
    instructions,
    messages: request.input,
    tools: [],
    output: outputFormat(output),
    ...(request.modelOptions ? { options: request.modelOptions } : {}),
  }));
}

/**
 * The final assistant text parsed as JSON, then by the schema. Text that is not JSON or fails the schema returns its
 * `issues` (paths and expectations, never the received text), which another answer can fix. A schema whose output is
 * not JSON is a developer error: it throws InvalidData (target "output").
 */
export function parseFinalOutput(schema: z.ZodType, text: string, wrapped: boolean): { output: JsonValue } | { issues: string[] } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { issues: [NOT_JSON_TEXT_ISSUE] };
  }
  const root = wrapped ? z.object({ [OUTPUT_WRAPPER_KEY]: schema }) : schema;
  let parsed: z.ZodSafeParseResult<unknown>;
  try {
    parsed = root.safeParse(value, { error: NO_ISSUE_MESSAGE });
  } catch (error) {
    // A transform may throw any value, also one whose prototype cannot be read (a revoked Proxy): that is rethrown.
    let overflow = false;
    try {
      overflow = error instanceof RangeError && error.message === STACK_OVERFLOW_MESSAGE;
    } catch {}
    if (overflow) return { issues: [TOO_MANY_ISSUES] };
    throw error;
  }
  if (!parsed.success) {
    const { issues } = parsed.error;
    const listed = formatIssues(root, issues.slice(0, MAX_REPAIR_ISSUES).map(withAllowedValues));
    if (issues.length > MAX_REPAIR_ISSUES) listed.push(`…and ${issues.length - MAX_REPAIR_ISSUES} more`);
    return { issues: listed };
  }
  checkJson(parsed.data, DATA_TARGET.OUTPUT);
  // An optional root can parse to undefined, which is not JSON.
  return { output: wrapped ? (parsed.data as Record<string, JsonValue | undefined>)[OUTPUT_WRAPPER_KEY] ?? null : parsed.data as JsonValue };
}

/** A listed enum issue expects some of its allowed values: built only for the issues a repair message lists. */
function withAllowedValues(issue: z.core.$ZodIssue): z.core.$ZodIssue {
  if (issue.code !== "invalid_value") return issue;
  const cut = (value: string) => value.length > MAX_REPAIR_VALUE_LENGTH ? value.slice(0, MAX_REPAIR_VALUE_LENGTH) + ELLIPSIS : value;
  const named = issue.values.slice(0, MAX_REPAIR_VALUES).map((value) => typeof value === "string" ? JSON.stringify(cut(value)) : cut(String(value)));
  if (issue.values.length > MAX_REPAIR_VALUES) named.push(ELLIPSIS);
  return { ...issue, expected: "one of " + named.join(", ") } as z.core.$ZodIssue;
}

/** The user message that asks the model to answer again; `issues` are paths and expectations only, never the received values. */
export function outputRepairMessage(issues: readonly string[]): MessageData {
  const text = "Your answer did not match the required output schema:\n" +
    issues.map((issue) => "- " + issue).join("\n") +
    "\nAnswer again with only the JSON that matches the schema, without any other text.";
  return MessageCodec.encode(new HumanMessage(text, { metadata: { [OUTPUT_REPAIR_METADATA_KEY]: true } }));
}

/** The text of the last assistant message among `messages`, "" without one. */
export function finalText(messages: readonly MessageData[]): string {
  const last = messages.findLast((message) => message.role === "assistant");
  return (last?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
}
