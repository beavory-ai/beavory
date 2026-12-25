import type { z } from "zod";
import { fail, requireId, type JsonObject, type JsonValue } from "@beavory/core";
import { INVALID_CONFIGURATION } from "./errors.js";
import { jsonSchema } from "./json-schema.js";

export type PayloadSchema = z.ZodType<JsonValue> | undefined;
/** What `ctx.suspend` takes after the definition: the payloadSchema's input, or nothing without one. */
export type PayloadArgs<P extends PayloadSchema> = P extends z.ZodType ? [payload: z.input<P>] : [];
/** What `resolve` gets and the interrupt stores: the payloadSchema's output, or null without one. */
export type PayloadOutput<P extends PayloadSchema> = P extends z.ZodType ? z.output<P> : null;

interface NodeInterruptionOptions<Id extends string, R extends z.ZodType, P extends PayloadSchema, U> {
  readonly id: Id;
  readonly version: number;
  readonly payloadSchema?: P;
  readonly responseSchema: R;
  readonly resolve: (response: z.output<R>, payload: PayloadOutput<P>) => U;
}

export interface NodeInterruption<R extends z.ZodType = any, P extends PayloadSchema = any, U = any, Id extends string = string>
  extends NodeInterruptionOptions<Id, R, P, U> {
  /** responseSchema's input side as JSON Schema, computed once by defineNodeInterruption. */
  readonly responseJsonSchema: JsonObject;
  /** payloadSchema's input side as JSON Schema; null without a payloadSchema. */
  readonly payloadJsonSchema: JsonObject | null;
}

export function defineNodeInterruption<Id extends string, R extends z.ZodType, U, P extends PayloadSchema = undefined>(
  definition: NodeInterruptionOptions<Id, R, P, U>,
): NodeInterruption<R, P, U, Id> {
  requireId(definition.id, "interruption id");
  if (!Number.isInteger(definition.version) || definition.version < 1)
    fail(INVALID_CONFIGURATION, "Invalid interruption version");
  return Object.freeze({
    ...definition,
    responseJsonSchema: jsonSchema(definition.responseSchema),
    payloadJsonSchema: definition.payloadSchema ? jsonSchema(definition.payloadSchema) : null,
  });
}

export const interruptionKey = (id: string, version: number) => id + "@" + version;

/** Returned by a node to suspend the graph; produced only by `ctx.suspend`, which parses the payload. */
export class Suspend {
  constructor(
    readonly definition: NodeInterruption,
    readonly payload: JsonValue,
  ) { }
}
