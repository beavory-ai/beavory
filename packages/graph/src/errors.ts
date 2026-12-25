import { BeavoryError } from "@beavory/core";

export const GRAPH_ERROR_CODE = {
  INVALID: "GraphInvalid",
  UNKNOWN_NODE: "GraphUnknownNode",
  STATE_CONFLICT: "GraphStateConflict",
  JOIN_INCOMPLETE: "GraphJoinIncomplete",
  NODE_FAILED: "GraphNodeFailed",
  RUN_NOT_FOUND: "GraphRunNotFound",
  RUN_CONFLICT: "GraphRunConflict",
} as const;
/** Core's code for a bad definition. */
export const INVALID_CONFIGURATION = "InvalidConfiguration";
export type GraphErrorCode = (typeof GRAPH_ERROR_CODE)[keyof typeof GRAPH_ERROR_CODE];

export class BeavoryGraphError extends BeavoryError {
  readonly name = "BeavoryGraphError";
}

export function graphError(
  code: GraphErrorCode,
  message: string,
  details?: Record<string, unknown>,
  cause?: unknown,
): never {
  throw new BeavoryGraphError(code, message, { details, ...(cause === undefined ? {} : { cause }) });
}
