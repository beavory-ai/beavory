/** The reason recorded when a cancellation gives no string reason: Agent, Session and Graph alike. */
export const DEFAULT_CANCEL_REASON = "Cancelled";

/** Turns an abort reason given by a caller into the reason recorded for the cancellation. */
export function cancelReasonOf(reason: unknown): string {
  return typeof reason === "string" && reason ? reason : DEFAULT_CANCEL_REASON;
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
