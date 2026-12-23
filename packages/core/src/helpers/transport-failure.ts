// Socket, DNS and undici failures a later attempt may pass, as Node's fetch reports them in an error's (cause's) `code`.
const TRANSPORT_ERROR_CODES = new Set([
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);
const ABORT_ERROR_NAME = "AbortError";
const TIMEOUT_ERROR_NAME = "TimeoutError";

/**
 * Whether `error`, or an error in its `cause` chain (SDKs wrap fetch's error, which wraps the socket's), is a network
 * failure or a timeout. An abort anywhere in the chain is the caller's choice, not a failure. Any object counts, not
 * only an `Error`: a plain-object cause or an error from another realm is not `instanceof Error`.
 */
export function isTransportFailure(error: unknown): boolean {
  const seen = new Set<object>();
  while (error !== null && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    const { name, code, cause } = error as { name?: unknown; code?: unknown; cause?: unknown };
    if (name === ABORT_ERROR_NAME) return false;
    if (name === TIMEOUT_ERROR_NAME || (typeof code === "string" && TRANSPORT_ERROR_CODES.has(code))) return true;
    error = cause;
  }
  return false;
}
