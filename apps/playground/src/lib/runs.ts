import type { GraphRunData, ListedStreamData, Page } from "@beavory/client";

export const RUNS_PER_PAGE = 50;
export const PERIODS = { "Any time": null, "Last hour": 3_600_000, "Last 24 hours": 86_400_000, "Last 7 days": 604_800_000 } as const;
export type Period = keyof typeof PERIODS;
export const sinceOf = (period: Period): number | null => PERIODS[period] === null ? null : Date.now() - PERIODS[period];

/** Storage still says `running` after a crash, or `interrupted` from a recovery; nobody holds such a run any more. */
export const CUT_OFF = "cut off";
export const statusOf = (run: Pick<ListedStreamData, "status" | "owned">): string =>
  run.status === "running" || run.status === "interrupted" ? run.owned ? "running" : CUT_OFF : run.status;
export const graphStatusOf = ({ status, leaseExpiresAt }: Pick<GraphRunData, "status" | "leaseExpiresAt">, now = Date.now()): string =>
  status === "running" && !(leaseExpiresAt && Date.parse(leaseExpiresAt) > now) ? CUT_OFF : status;

const TOOL_OUTCOME_UNKNOWN = "ToolOutcomeUnknown";
/** Why a cancelled run ended. */
export const whyClosed = (reason: string | null): string => reason === TOOL_OUTCOME_UNKNOWN
  ? "This run is closed. A tool was cut off and may or may not have done its work, so it was not run again. Check before you ask for it again."
  : reason ?? "Stopped";

/** The newest `limit` items that began after `since`, from a list that has the newest first; `more` says that others follow. */
export async function readNewest<T>(
  list: (options: { cursor?: string; limit: number }) => Promise<Page<T>>, startOf: (item: T) => string, limit: number, since: number | null,
): Promise<{ items: T[]; more: boolean }> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ cursor, limit: Math.min(RUNS_PER_PAGE, limit - items.length) });
    const recent = since === null ? page.items : page.items.filter(item => Date.parse(startOf(item)) >= since);
    items.push(...recent);
    if (recent.length < page.items.length) return { items, more: false };
    cursor = page.nextCursor ?? undefined;
  } while (cursor && items.length < limit);
  return { items, more: cursor !== undefined };
}
