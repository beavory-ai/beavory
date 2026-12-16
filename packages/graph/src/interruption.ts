import { fail, requireId, type InputDefinition, type JsonValue } from "@tessar/core";

/** Core's code for a bad definition, the same one requireId raises for the id. */
const INVALID_CONFIGURATION = "InvalidConfiguration";

export interface NodeInterruption<R = any, P extends JsonValue = any, U = any> {
  readonly id: string;
  readonly version: number;
  readonly response: InputDefinition<R>;
  readonly resolve: (response: R, payload: P) => U;
}

export function defineNodeInterruption<R, P extends JsonValue, U>(
  definition: NodeInterruption<R, P, U>,
): NodeInterruption<R, P, U> {
  requireId(definition.id, "interruption id");
  if (!Number.isInteger(definition.version) || definition.version < 1)
    fail(INVALID_CONFIGURATION, "Invalid interruption version");
  return Object.freeze({ ...definition });
}

export const interruptionKey = (id: string, version: number) => id + "@" + version;

/** Returned by a node to suspend the graph; produced only by `ctx.suspend`. */
export class Suspend {
  constructor(
    readonly definition: NodeInterruption,
    readonly payload: JsonValue,
  ) {}
}
