import { setTimeout as delay } from "node:timers/promises";

// MongoDB Search builds indexes and shows writes asynchronously; every search test waits this long, polling this often.
export const SEARCH_READY_TIMEOUT_MS = 90_000;
const SEARCH_POLL_MS = 500;
const INVALID_STATE = "InvalidState";

/** Runs `query` until `ready` accepts its result; a search index still building (InvalidState) counts as not ready. */
export async function whenSearchReady<T>(query: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + SEARCH_READY_TIMEOUT_MS;
  for (;;) {
    try {
      const value = await query();
      if (ready(value)) return value;
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === INVALID_STATE)) throw error;
    }
    if (Date.now() >= deadline) throw Error(`MongoDB Search did not become ready within ${SEARCH_READY_TIMEOUT_MS / 1000} seconds`);
    await delay(SEARCH_POLL_MS);
  }
}
