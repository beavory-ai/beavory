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
/** Real wrapping chains (SDK error, fetch error, socket error) are a few levels deep; a getter can make one endless. */
const MAX_CAUSE_DEPTH = 16;

/**
 * Whether `error`, or an error in its `cause` chain (SDKs wrap fetch's error, which wraps the socket's), is a network
 * failure or a timeout. An abort anywhere in the chain is the caller's choice, not a failure. Any object counts, not
 * only an `Error`: a plain-object cause or an error from another realm is not `instanceof Error`. A property that
 * throws on read (a Proxy, a getter) ends the walk as "not a network failure": this runs in catch blocks, where a
 * throw would replace the real error.
 */
export function isTransportFailure(error: unknown): boolean {
  const seen = new Set<object>();
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && error !== null && typeof error === "object" && !seen.has(error); depth++) {
    seen.add(error);
    let name: unknown, code: unknown, cause: unknown;
    try {
      ({ name, code, cause } = error as { name?: unknown; code?: unknown; cause?: unknown });
    } catch {
      return false;
    }
    if (name === ABORT_ERROR_NAME) return false;
    if (name === TIMEOUT_ERROR_NAME || (typeof code === "string" && TRANSPORT_ERROR_CODES.has(code))) return true;
    error = cause;
  }
  return false;
}
