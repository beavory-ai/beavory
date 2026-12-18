import type { z } from "zod";
import { fail, requireId, type JsonObject, type JsonValue } from "@tessar/core";
import { jsonSchema } from "./json-schema.js";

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

export const interruptionKey = (id: string, version: number) => id + "@" + version;

/** Returned by a node to suspend the graph; produced only by `ctx.suspend`. */
export class Suspend {
  constructor(
    readonly definition: NodeInterruption,
    readonly payload: JsonValue,
  ) {}
}
