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
 * failure or a timeout. An abort anywhere in the chain is the caller's choice, not a failure.
 */
export function isTransportFailure(error: unknown): boolean {
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    if (error.name === ABORT_ERROR_NAME) return false;
    const { code } = error as Error & { code?: unknown };
    if (error.name === TIMEOUT_ERROR_NAME || (typeof code === "string" && TRANSPORT_ERROR_CODES.has(code)))
      return true;
    error = error.cause;
  }
  return false;
}
