import { ABORT_EVENT, HTTP_METHOD, type Transport } from "../transport.js";
import { BeavoryClientError } from "../errors.js";
import type { Scope } from "../wire.js";
import { RESOURCE } from "./paths.js";

const ABORT_RETRY_DELAY_MS = 50;
const NOT_FOUND = "NotFound";
const CANCELLED = "Cancelled";
/** After this long without reaching the execution, the call gives up and closes its request. */
const ABORT_RETRY_LIMIT_MS = 30_000;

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
  /** The signal the request and its SSE body follow; aborted only when the execution could not be. */
  readonly request?: AbortSignal;
  constructor(private readonly signal: AbortSignal | undefined, private readonly abortExecution: () => Promise<void>) {
    if (!signal) return;
    signal.throwIfAborted();
    this.request = this.controller.signal;
    signal.addEventListener(ABORT_EVENT, this.onAbort, { once: true });
  }
  private readonly onAbort = (): void => { this.abortExecution().catch(() => this.controller.abort(this.signal!.reason)); };
  /** The error a failed request rejects the call with: the signal's reason when core refused the call because the signal had aborted before it started. */
  failure(error: unknown): unknown {
    return this.signal?.aborted && BeavoryClientError.isInstance(error) && error.remote?.code === CANCELLED ? this.signal.reason : error;
  }
  readonly detach = (): void => { this.signal?.removeEventListener(ABORT_EVENT, this.onAbort); };
}

/**
 * The signal of one Agent or graph call, which the server knows by `callId`. The abort names that call, not its execution,
 * so it stops only what the call still runs: a question it left waiting stays, and so does a later call.
 */
export class RemoteCall extends CallSignal {
  private ended = false;
  constructor(transport: Transport, path: readonly string[], signal: AbortSignal | undefined, scope: Scope | undefined,
    readonly callId = signal && crypto.randomUUID()) {
    super(signal, () => this.send(() => transport.request(HTTP_METHOD.POST, [...path, RESOURCE.CALLS, callId!, RESOURCE.ABORT], { body: { reason: signalReason(signal!.reason), scope } })));
  }
  /** Marks the call as over: its response or its stream ended. */
  end(): void { this.ended = true; this.detach(); }
  /** The server answers `NotFound` until the call's request reaches it, once the call is over there, and when another server runs it. */
  private async send(abort: () => Promise<void>): Promise<void> {
    const deadline = Date.now() + ABORT_RETRY_LIMIT_MS;
    while (!this.ended) {
      try { return await abort(); }
      catch (error) {
        if (!BeavoryClientError.isInstance(error) || error.remote?.code !== NOT_FOUND || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, ABORT_RETRY_DELAY_MS));
      }
    }
  }
}
