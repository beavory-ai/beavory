import type { ErrorInfo } from "./wire.js";

export const CLIENT_ERROR_CODE = {
  INVALID_CONFIGURATION: "InvalidConfiguration",
  HTTP_ERROR: "HttpError",
  INVALID_RESPONSE: "InvalidResponse",
  CONSUMER_ALREADY_ATTACHED: "ConsumerAlreadyAttached",
  INVALID_STATE: "InvalidState",
} as const;
// HTTP statuses a later attempt may pass, as Beavory servers report them: timeout, rate limit and server errors.
const RETRYABLE_STATUS = [408, 429];
const SERVER_ERROR_STATUS = 500;
const retryableStatus = (status?: number) =>
  status !== undefined && (RETRYABLE_STATUS.includes(status) || status >= SERVER_ERROR_STATUS);

export class BeavoryClientError extends Error {
  readonly source = "beavory" as const;
  readonly details = undefined;
  readonly status?: number;
  readonly remote?: ErrorInfo;
  static isInstance<E extends BeavoryClientError>(this: abstract new (...args: any[]) => E, value: unknown): value is E {
    return value instanceof this;
  }
  constructor(readonly code: string, message: string, options: { status?: number; remote?: ErrorInfo; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.status = options.status;
    this.remote = options.remote;
  }
  toJSON(): ErrorInfo {
    return { source: this.source, name: this.name, code: this.code, message: this.message, retryable: this.remote?.retryable ?? retryableStatus(this.status) };
  }
}
