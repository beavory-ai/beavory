import { z } from "zod";
import { immutable, type JsonObject, type JsonValue } from "../helpers/json.js";
import { DATA_TARGET, invalid, parseData } from "../helpers/schema-data.js";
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

/** The final assistant text parsed as JSON, then by the schema. Throws InvalidData (target "output") without the received text. */
export function parseFinalOutput(schema: z.ZodType, text: string, wrapped: boolean): JsonValue {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    invalid(DATA_TARGET.OUTPUT, [NOT_JSON_TEXT_ISSUE]);
  }
  if (!wrapped) return parseData(schema, value, DATA_TARGET.OUTPUT) as JsonValue;
  const parsed = parseData(z.object({ [OUTPUT_WRAPPER_KEY]: schema }), value, DATA_TARGET.OUTPUT);
  // An optional root can parse to undefined, which is not JSON.
  return (parsed as Record<string, JsonValue | undefined>)[OUTPUT_WRAPPER_KEY] ?? null;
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
