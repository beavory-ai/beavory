import { isTransportFailure } from "./helpers/transport-failure.js";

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
/**
 * `value[key]`, or undefined when reading it throws (a revoked Proxy, a throwing getter), as if it were missing:
 * errorInfo runs in catch blocks, where a throw would replace the real error.
 */
function read(value: unknown, key: string): unknown {
  try {
    return value === null || value === undefined ? undefined : (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}
function attempt<T>(action: () => T, fallback: T): T {
  try {
    return action();
  } catch {
    return fallback;
  }
}
function isRetryable(error: unknown): boolean {
  if (TessarError.isInstance(error)) return read(error, "retryable") === true;
  if (error === null || typeof error !== "object") return false;
  const retryable = read(error, "retryable"), status = read(error, "status");
  if (typeof retryable === "boolean" && attempt(() => Object.hasOwn(error, "retryable"), false)) return retryable;
  // A network failure or timeout (C7), also wrapped in an SDK's error.
  if (isTransportFailure(error)) return true;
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
  const source = TessarError.isInstance(error) ? read(error, "source") : undefined;
  const selected: ErrorOrigin = previous ?? {
    ...(origin ?? { source: "tessar" as const }),
    ...(typeof source === "string" ? { source: source as ErrorOrigin["source"] } : {}),
  };
  if (object && origin && !previous) origins.set(object, selected);
  const value = object as Record<string, unknown> | undefined;
  const details =
    TessarError.isInstance(error)
      ? (read(error, "details") as Record<string, unknown> | undefined)
      : Object.fromEntries(
          ["status", "requestID", "request_id", "type", "param"].flatMap(
            (key) => {
              const field = read(value, key);
              return typeof field === "string" ||
                typeof field === "boolean" ||
                (typeof field === "number" && Number.isFinite(field))
                ? [[key, field]]
                : [];
            },
          ),
        );
  const isError = attempt(() => error instanceof Error, false);
  const ownName = read(error, "name"), constructorName = read(read(error, "constructor"), "name");
  const name = !isError
    ? "Error"
    : typeof ownName === "string" && ownName !== "Error"
      ? ownName
      : typeof constructorName === "string" ? constructorName : "Error";
  const code = read(value, "code"), message = isError ? read(error, "message") : attempt(() => String(error), "");
  const stored = attempt(() => (details && Object.keys(details).length ? storable(details) : undefined), undefined);
  const info: ErrorInfo = {
    ...selected,
    name: storable(name),
    code: storable(typeof code === "string" ? code : name),
    message: storable(typeof message === "string" ? message : ""),
    retryable: isRetryable(error),
    ...(stored ? { details: stored } : {}),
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
