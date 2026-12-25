import { BeavoryError } from "../errors.js";
import { hasUnstorableText } from "../helpers/json.js";
import { checkStorable, DATA_TARGET } from "../helpers/schema-data.js";

const REASON_PATH = "reason";
const CANCELLED_CODE = "Cancelled";

/** The reason recorded when a cancellation gives no string reason: Agent, Session and Graph alike. */
export const DEFAULT_CANCEL_REASON = "Cancelled";

/** The reason recorded for the abort of a signal or a stream handle. Neither can refuse it, so a reason that cannot be stored becomes the default. */
export function cancelReasonOf(reason: unknown): string {
  return typeof reason === "string" && reason && !hasUnstorableText(reason) ? reason : DEFAULT_CANCEL_REASON;
}

/** The reason recorded for an Agent's or Session's abort(). One that cannot be stored rejects with `InvalidData` before anything stops. */
export function requireCancelReason(reason: unknown): string {
  if (typeof reason === "string") checkStorable(reason, DATA_TARGET.RECORD, undefined, REASON_PATH);
  return cancelReasonOf(reason);
}

/** Throws once the execution was cancelled. Checked last before a question is stored: from then on only abort() ends it. */
export function checkCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new BeavoryError(CANCELLED_CODE, "Execution cancelled");
}

export async function abortable<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  error: () => Error,
): Promise<T> {
  let onAbort: () => void = () => { };
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(error());
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
