export interface ErrorOrigin {
  source: "tessar" | "provider" | "plugin" | "tool" | "storage" | "application";
  providerId?: string;
  modelId?: string;
  pluginId?: string;
  eventId?: string;
  toolName?: string;
  backendId?: string;
}
export interface ErrorInfo extends ErrorOrigin {
  name: string;
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

// Associate provenance without modifying exceptions owned by SDKs or plugins.
const origins = new WeakMap<object, ErrorOrigin>();
const NUL = "\u0000";
const REPLACEMENT_CHARACTER = "\uFFFD";
// Text copied from a thrown error is recorded; storage rejects U+0000 and lone surrogates.
function storable<T>(value: T): T {
  if (typeof value === "string")
    return value.toWellFormed().replaceAll(NUL, REPLACEMENT_CHARACTER) as T;
  if (Array.isArray(value)) return value.map(storable) as T;
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [storable(key), storable(item)])) as T;
  return value;
}
const causes = new WeakMap<ErrorInfo, unknown>();
// HTTP statuses a later attempt may pass (C7): timeout, rate limit and every server error.
const RETRYABLE_STATUS = [408, 429];
const SERVER_ERROR_STATUS = 500;
// Socket and DNS failures a later attempt may pass (C7), as Node's fetch reports them in `cause.code`.
const RETRYABLE_NETWORK_CODES = [
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
];
const codeOf = (value: unknown): unknown => (value !== null && typeof value === "object" ? (value as { code?: unknown }).code : undefined);
function isRetryable(error: unknown): boolean {
  if (TessarError.isInstance(error)) return error.retryable;
  if (error === null || typeof error !== "object") return false;
  const { retryable, status, cause } = error as { retryable?: unknown; status?: unknown; cause?: unknown };
  if (Object.hasOwn(error, "retryable") && typeof retryable === "boolean") return retryable;
  if ([codeOf(error), codeOf(cause)].some((code) => typeof code === "string" && RETRYABLE_NETWORK_CODES.includes(code))) return true;
  return typeof status === "number" && (RETRYABLE_STATUS.includes(status) || status >= SERVER_ERROR_STATUS);
}

export interface TessarErrorOptions extends ErrorOptions {
  source?: ErrorOrigin["source"];
  details?: Record<string, unknown>;
  /** Whether a later attempt may succeed; reported as `ErrorInfo.retryable`. Default false. */
  retryable?: boolean;
}

export class TessarError extends Error {
  readonly source: ErrorOrigin["source"];
  readonly details?: Record<string, unknown>;
  readonly retryable: boolean;
  static isInstance<E extends TessarError>(
    this: abstract new (...args: any[]) => E,
    value: unknown,
  ): value is E {
    try {
      return value instanceof this;
    } catch {
      return false;
    }
  }
  constructor(
    readonly code: string,
    message: string,
    options: TessarErrorOptions = {},
  ) {
    super(message, options);
    this.name = new.target === TessarError ? "TessarError" : new.target.name;
    this.source = options.source ?? "tessar";
    this.details = options.details;
    this.retryable = options.retryable ?? false;
  }
  toJSON(): ErrorInfo {
    return errorInfo(this);
  }
}
export function fail(code: string, message: string): never {
  throw new TessarError(code, message);
}
export function requireId(id: string, name = "id", code = "InvalidConfiguration"): string {
  if (typeof id !== "string" || !id.trim())
    fail(code, name + " must be a nonempty string");
  return id;
}
export function errorInfo(error: unknown, origin?: ErrorOrigin): ErrorInfo {
  const object =
    error !== null && (typeof error === "object" || typeof error === "function")
      ? error
      : undefined;
  const previous = object && origins.get(object);
  const selected: ErrorOrigin = previous ?? {
    ...(origin ?? { source: "tessar" as const }),
    ...(TessarError.isInstance(error) ? { source: error.source } : {}),
  };
  if (object && origin && !previous) origins.set(object, selected);
  const value = object as Record<string, unknown> | undefined;
  const details =
    TessarError.isInstance(error)
      ? error.details
      : Object.fromEntries(
          ["status", "requestID", "request_id", "type", "param"].flatMap(
            (key) => {
              const field = value?.[key];
              return typeof field === "string" ||
                typeof field === "boolean" ||
                (typeof field === "number" && Number.isFinite(field))
                ? [[key, field]]
                : [];
            },
          ),
        );
  const name =
    error instanceof Error
      ? error.name === "Error"
        ? error.constructor.name
        : error.name
      : "Error";
  const info: ErrorInfo = {
    ...selected,
    name: storable(name),
    code: storable(typeof value?.code === "string" ? value.code : name),
    message: storable(error instanceof Error ? error.message : String(error)),
    retryable: isRetryable(error),
    ...(details && Object.keys(details).length ? { details: storable(details) } : {}),
  };
  causes.set(info, error);
  return info;
}
/** Retain the original exception in-process; persisted errors retain their source. */
export function errorFromInfo(info: ErrorInfo): unknown {
  if (causes.has(info)) return causes.get(info);
  const error =
    info.source === "tessar"
      ? new TessarError(info.code, info.message, { details: info.details, retryable: info.retryable })
      : Object.assign(new Error(info.message), {
          name: info.name,
          code: info.code,
          ...info.details,
          retryable: info.retryable,
        });
  origins.set(error, info);
  return error;
}
