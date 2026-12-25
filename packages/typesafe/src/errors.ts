import { BeavoryError, type JsonValue } from "@beavory/core";

// HTTP statuses a later attempt may pass, as core's errorInfo reports them: timeout, rate limit and server errors.
const RETRYABLE_STATUS = [408, 429];
const SERVER_ERROR_STATUS = 500;

/** HTTP provider failure, with its original body and response identity. */
export class TypeSafeAPIError extends BeavoryError {
  readonly name = "TypeSafeAPIError";
  constructor(
    readonly status: number,
    readonly body: JsonValue,
    readonly requestId: string | null,
  ) {
    super("TypeSafeAPIError", `TypeSafe HTTP ${status}`, {
      source: "provider",
      details: { status, body, requestId },
      retryable: RETRYABLE_STATUS.includes(status) || status >= SERVER_ERROR_STATUS,
    });
  }
}

/** The provider returned HTTP success without a valid native response. */
export class TypeSafeResponseError extends BeavoryError {
  readonly name = "TypeSafeResponseError";
  constructor(
    message: string,
    readonly body: string,
  ) {
    super("TypeSafeResponseError", message, {
      source: "provider",
      details: { body },
    });
  }
}
