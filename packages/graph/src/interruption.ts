import { z } from "zod";
import { fail, immutable, requireId, type JsonObject, type JsonValue } from "@tessar/core";

/** Core's code for a bad definition, the same one requireId raises for the id. */
const INVALID_CONFIGURATION = "InvalidConfiguration";

interface NodeInterruptionOptions<R extends z.ZodType, P extends JsonValue, U> {
  readonly id: string;
  readonly version: number;
  readonly responseSchema: R;
  readonly resolve: (response: z.output<R>, payload: P) => U;
}

export interface NodeInterruption<R extends z.ZodType = any, P extends JsonValue = any, U = any>
  extends NodeInterruptionOptions<R, P, U> {
  /** responseSchema's input side as JSON Schema, computed once by defineNodeInterruption. */
  readonly responseJsonSchema: JsonObject;
}

export function defineNodeInterruption<R extends z.ZodType, P extends JsonValue, U>(
  definition: NodeInterruptionOptions<R, P, U>,
): NodeInterruption<R, P, U> {
  requireId(definition.id, "interruption id");
  if (!Number.isInteger(definition.version) || definition.version < 1)
    fail(INVALID_CONFIGURATION, "Invalid interruption version");
  return Object.freeze({ ...definition, responseJsonSchema: jsonSchema(definition.responseSchema) });
}

/** @internal A schema's input side as frozen plain JSON Schema; one JSON Schema cannot represent fails as InvalidConfiguration. */
export function jsonSchema(schema: z.ZodType): JsonObject {
  let converted: unknown;
  try {
    converted = z.toJSONSchema(schema, { io: "input" });
  } catch (error) {
    fail(INVALID_CONFIGURATION, "Schema cannot be represented as JSON Schema: " + (error as Error).message);
  }
  // Zod attaches a non-enumerable Standard Schema validator; keep only JSON.
  return immutable(JSON.parse(JSON.stringify(converted))) as JsonObject;
}

export const interruptionKey = (id: string, version: number) => id + "@" + version;

/** Returned by a node to suspend the graph; produced only by `ctx.suspend`. */
export class Suspend {
  constructor(
    readonly definition: NodeInterruption,
    readonly payload: JsonValue,
  ) {}
}
