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
import { attempt } from "../helpers/attempt.js";
type PayloadSchema = z.ZodType<JsonValue> | undefined;
/** What suspend takes: the payloadSchema's input, or nothing without one. */
export type PayloadArgs<P extends PayloadSchema> = P extends z.ZodType ? [payload: z.input<P>] : [];
/** What resolve gets: the payloadSchema's output, or null without one. */
export type PayloadOutput<P extends PayloadSchema> = P extends z.ZodType ? z.output<P> : null;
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
/**
 * Plugin packages declare the interruptions their hooks suspend with here, by id, so typed Agents list them in
 * `InterruptOf`: `declare module "@beavory/core" { interface InterruptionMap { approval: typeof approval } }`.
 */
export interface InterruptionMap { }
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
    ...payload: PayloadArgs<P>
  ): SuspendDecision;
}
export class Suspension extends Error {
  constructor() {
    super("Execution suspended");
  }
}
/** Whether a thrown value is a Suspension; false, not a throw, for one whose prototype cannot be read (a revoked Proxy). */
export function isSuspension(value: unknown): value is Suspension {
  return attempt(() => value instanceof Suspension, false);
}
