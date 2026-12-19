import { z } from "zod";
import { immutable, type JsonObject, type JsonValue } from "../helpers/json.js";
import { DATA_TARGET, invalid, parseData } from "../helpers/schema-data.js";
import type { Instruction } from "../instructions/instruction.js";
import type { MessageData } from "../messages/message.js";
import type { ModelOutputFormat } from "../models/contract.js";
import { providerCall, selectAdapter } from "../models/stream.js";
import type { RegistryLease } from "../plugins/registry.js";
import { fingerprint } from "../state/commit.js";
import { OUTPUT_WRAPPER_KEY, type ExecutionOutput } from "../state/schema.js";
import { jsonSchema } from "../tools/json-schema.js";
import type { ExecutionRequest } from "./frame.js";

/** The `name` core gives every structured output request. */
const STRUCTURED_OUTPUT_NAME = "output";
const NOT_JSON_TEXT_ISSUE = "value: expected JSON text";

/** What an execution stores for its outputSchema: the JSON Schema the model writes (the schema's input), whether it is wrapped as `{ value }`, and its fingerprint. */
export async function outputSpec(schema: z.ZodType): Promise<ExecutionOutput> {
  const rendered = jsonSchema(schema, "input");
  const wrapped = rendered.type !== "object";
  let sent: JsonObject = rendered;
  if (wrapped) {
    // Root-level keywords stay at the root so `$ref`s into `$defs` keep resolving.
    const { $schema, $defs, ...inner } = rendered;
    sent = immutable({
      ...($schema === undefined ? {} : { $schema }),
      type: "object",
      properties: { [OUTPUT_WRAPPER_KEY]: inner },
      required: [OUTPUT_WRAPPER_KEY],
      additionalProperties: false,
      ...($defs === undefined ? {} : { $defs }),
    }) as JsonObject;
  }
  return { jsonSchema: sent, wrapped, fingerprint: await fingerprint(sent) };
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
  return (parsed as Record<string, JsonValue>)[OUTPUT_WRAPPER_KEY]!;
}

/** The text of the last assistant message among `messages`, "" without one. */
export function finalText(messages: readonly MessageData[]): string {
  const last = messages.findLast((message) => message.role === "assistant");
  return (last?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
}
