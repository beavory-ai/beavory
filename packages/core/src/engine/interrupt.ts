import type { z } from "zod";
import { fail, requireId } from "../errors.js";
import type { JsonObject, JsonValue } from "../helpers/json.js";
import { jsonSchema } from "../tools/json-schema.js";
import type {
  ControlDecision,
  ResolvedDecision,
  SuspendDecision,
} from "../events/type.js";
import type { PluginStateContext } from "../state/plugin-state.js";
import type { ExecutionHookContext } from "./tracked-effects.js";
type PayloadSchema = z.ZodType<JsonValue> | undefined;
/** What suspend takes: the payloadSchema's input, or any JSON without one. */
export type PayloadInput<P extends PayloadSchema> = P extends z.ZodType ? z.input<P> : JsonValue;
/** What resolve gets: the payloadSchema's output, or the JSON given to suspend without one. */
export type PayloadOutput<P extends PayloadSchema> = P extends z.ZodType ? z.output<P> : JsonValue;
interface InterruptionOptions<
  R extends z.ZodType,
  D extends ResolvedDecision,
  P extends PayloadSchema,
> {
  readonly id: string;
  readonly version: number;
  readonly responseSchema: R;
  readonly payloadSchema?: P;
  readonly resolve: (response: z.output<R>, payload: PayloadOutput<P>) => D;
}
export interface InterruptionDefinition<
  R extends z.ZodType = any,
  D extends ResolvedDecision = ResolvedDecision,
  P extends PayloadSchema = any,
> extends InterruptionOptions<R, D, P> {
  /** responseSchema's input side as JSON Schema, computed once by defineInterruption. */
  readonly responseJsonSchema: JsonObject;
}
export function defineInterruption<
  R extends z.ZodType,
  D extends ResolvedDecision,
  P extends PayloadSchema = undefined,
>(
  definition: InterruptionOptions<R, D, P>,
): InterruptionDefinition<R, D, P> {
  requireId(definition.id);
  if (!Number.isInteger(definition.version) || definition.version < 1)
    fail("InvalidConfiguration", "Invalid interruption version");
  return Object.freeze({
    ...definition,
    responseJsonSchema: jsonSchema(definition.responseSchema, "input"),
  });
}
export interface DecisionHookContext<
  D extends ControlDecision = ControlDecision,
> extends ExecutionHookContext {
  readonly state: PluginStateContext;
  readonly signal: AbortSignal;
  readonly threadId: string;
  readonly streamId: string;
  suspend<R extends z.ZodType, P extends PayloadSchema>(
    definition: InterruptionDefinition<R, Exclude<D, SuspendDecision>, P>,
    payload: PayloadInput<P>,
  ): SuspendDecision;
}
export class Suspension extends Error {
  constructor() {
    super("Execution suspended");
  }
}
