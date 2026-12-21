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
   * The error a failed request rejects the call with. When its abort ended the execution before the request reached it,
   * as for a resume whose stream was cancelled while suspended, a 4xx answer only says so: the call rejects with the
   * signal's reason, as when no abort could be sent.
   */
  async failure(error: unknown): Promise<unknown> {
    const status = TessarClientError.isInstance(error) ? error.status ?? 0 : 0;
    if (status < HTTP_CLIENT_ERROR_MIN || status >= HTTP_SERVER_ERROR_MIN || !(await this.aborting)) return error;
    return this.signal!.reason;
  }
  readonly detach = (): void => { this.signal?.removeEventListener(ABORT_EVENT, this.onAbort); };
}
