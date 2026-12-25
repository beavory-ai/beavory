import { matchesScope, type Scope } from "@beavory/core";
import { BeavoryServerError } from "../errors.js";

const CALL_ID_IN_USE = "RegistrationConflict";

interface OpenCall { control: AbortController; started: PromiseWithResolvers<void>; scope: Scope | undefined }
/** One HTTP call that runs an execution or a graph run, from its request to its end. */
export interface HttpCall { readonly signal: AbortSignal; started(): void; end(): void }

/**
 * The HTTP calls that are running, by the `callId` their client chose. A client's signal aborts the signal of its own call
 * and nothing else, so core rules on what that does: a question the call has stored stays, and so does a later call.
 */
export class HttpCalls {
  private readonly open = new Map<string, OpenCall>();
  /**
   * `atOnce`: an abort does not wait for `started()`, so core refuses what has not started: a continuation then leaves the
   * stored execution as it was. New input waits instead, so its run ends cancelled.
   */
  start(owner: string, callId: string | undefined, scope: Scope | undefined, atOnce: boolean): HttpCall {
    const control = new AbortController(), started = Promise.withResolvers<void>(), key = JSON.stringify([owner, callId]);
    if (atOnce) started.resolve();
    if (callId !== undefined) {
      if (this.open.has(key)) throw new BeavoryServerError(CALL_ID_IN_USE, "A running call already has callId " + callId);
      this.open.set(key, { control, started, scope });
    }
    return {
      signal: control.signal, started: started.resolve,
      end: () => { if (callId !== undefined) this.open.delete(key); started.resolve(); },
    };
  }
  /** False when no such call runs here in `scope`. */
  async abort(owner: string, callId: string, reason: string | undefined, scope: Scope | undefined): Promise<boolean> {
    const call = this.open.get(JSON.stringify([owner, callId]));
    if (!call || !matchesScope(call.scope ?? {}, scope)) return false;
    await call.started.promise;
    call.control.abort(reason);
    return true;
  }
}
