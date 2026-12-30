import { useCallback } from "react";
import { BeavoryClientError, type BeavoryClient, type EvalExperimentData } from "@beavory/client";
import { usePolled } from "@/hooks/use-polled";

const NOT_FOUND = 404;
const EVERY_MS = 60_000;

/** The scorers of the server's code; `scorers` is null on a server without evals. */
export function useScorers(client: BeavoryClient) {
  return usePolled(useCallback(async (): Promise<{ scorers: readonly EvalExperimentData["scorers"][number][] | null }> => {
    try { return { scorers: await client.evals.scorers.list() }; }
    catch (error) { if (error instanceof BeavoryClientError && error.status === NOT_FOUND) return { scorers: null }; throw error; }
  }, [client]), EVERY_MS);
}
