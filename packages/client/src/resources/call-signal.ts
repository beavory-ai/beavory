import { ABORT_EVENT } from "../transport.js";
import { TessarClientError } from "../errors.js";

const ABORT_RETRY_DELAY_MS = 50;
const HTTP_CLIENT_ERROR_MIN = 400;
const HTTP_SERVER_ERROR_MIN = 500;
/** After this long without reaching the execution, the call gives up and closes its request. */
const ABORT_RETRY_LIMIT_MS = 30_000;

/**
 * Sends `abort` until it reaches the call's execution. Until the call's request registers it on the server, the abort
 * route answers an error whose code is in `notYet`: that is retried until the call's response arrives or the limit passes.
 */
export async function abortWhenReached(abort: () => Promise<void>, notYet: readonly string[], responded: () => boolean): Promise<void> {
  const deadline = Date.now() + ABORT_RETRY_LIMIT_MS;
  while (true) {
    const late = responded() || Date.now() >= deadline;
    try { return await abort(); }
    catch (error) {
      if (late || !TessarClientError.isInstance(error) || !notYet.includes(error.remote?.code as string)) throw error;
      await new Promise(resolve => setTimeout(resolve, ABORT_RETRY_DELAY_MS));
    }
  }
}

/** The reason an aborted signal sends: a string the server takes. A signal cannot refuse one, so any other is left out and the default is recorded. */
export function signalReason(reason: unknown): string | undefined {
  return typeof reason === "string" && reason.isWellFormed() && !reason.includes("\0") ? reason : undefined;
}

/** Settles with `value`, or rejects once ABORT_RETRY_LIMIT_MS have passed without it, so the call closes its request. */
export async function withinAbortLimit<T>(value: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(reject, ABORT_RETRY_LIMIT_MS); });
  try { return await Promise.race([value, limit]); }
  finally { clearTimeout(timer); }
}

/**
 * Spec 6.9: aborting a call's signal aborts its execution on the server, and the request stays open for the cancelled
 * outcome. When no abort could be sent, the request closes instead and the call rejects with the signal's reason.
 */
export class CallSignal {
  private readonly controller = new AbortController();
  /** Whether the execution's abort succeeded; set once the signal aborts. */
  private aborting?: Promise<boolean>;
  /** The signal the request and its SSE body follow; aborted only when the execution could not be. */
  readonly request?: AbortSignal;
  constructor(private readonly signal: AbortSignal | undefined, private readonly abortExecution: () => Promise<void>) {
    if (!signal) return;
    signal.throwIfAborted();
    this.request = this.controller.signal;
    signal.addEventListener(ABORT_EVENT, this.onAbort, { once: true });
  }
  private readonly onAbort = (): void => {
    this.aborting = this.abortExecution().then(() => true, () => { this.controller.abort(this.signal!.reason); return false; });
  };
  /**
   * The error a failed `{ resume }` or `{ recover }` request rejects the call with. When its abort cancelled the stored stream before
   * the request reached it, a 4xx answer only says so: the call rejects with the signal's reason, as when no abort could
   * be sent. A new input's 4xx is its own admission failure and is never rewritten, so callers pass only a continuation's.
   */
  async failure(error: unknown): Promise<unknown> {
    const status = TessarClientError.isInstance(error) ? error.status ?? 0 : 0;
    if (status < HTTP_CLIENT_ERROR_MIN || status >= HTTP_SERVER_ERROR_MIN || !(await this.aborting)) return error;
    return this.signal!.reason;
  }
  readonly detach = (): void => { this.signal?.removeEventListener(ABORT_EVENT, this.onAbort); };
}
