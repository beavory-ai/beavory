import { BeavoryError } from "@beavory/core";

export const SERVER_ERROR_CODE = {
  DISPOSED: "Disposed",
  AGENT_NOT_FOUND: "AgentNotFound",
  CONTROLLER_NOT_FOUND: "ControllerNotFound",
  GRAPH_NOT_FOUND: "GraphNotFound",
  SESSIONS_NOT_SUPPORTED: "SessionsNotSupported",
  UNAUTHORIZED: "Unauthorized",
  FORBIDDEN: "Forbidden",
  INVALID_AUTH_RESULT: "InvalidAuthResult",
  ALREADY_LISTENING: "AlreadyListening",
  CANCELLED: "Cancelled",
  STREAM_NOT_FOUND: "StreamNotFound",
} as const;

export class BeavoryServerError extends BeavoryError {
  readonly name = "BeavoryServerError";
}
