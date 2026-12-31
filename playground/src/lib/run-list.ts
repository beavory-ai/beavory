import type { BeavoryClient, GraphRunData, ListedStreamData, Page } from "@beavory/client";
import { keyOf } from "./graph-run";
import type { Route } from "./route";
import { CUT_OFF, graphStatusOf, readNewest, statusOf } from "./runs";

export const ALL = "", WAITING = "suspended";
export const STATUSES = ["running", CUT_OFF, WAITING, "completed", "stopped", "failed", "cancelled"] as const;
export type Status = (typeof STATUSES)[number] | typeof ALL;
export type Kind = "agents" | "graphs";
export interface Row { key: string; owner: string; status: string; startedAt: string; durationMs: number | null; tokens: number | null; /** Of a chat; `null` until it was read. */ runs?: number | null; run: ListedStreamData | GraphRunData }

/** The newest runs of these agents or graphs. */
export async function listRuns(client: BeavoryClient, kind: Kind, ids: readonly string[], { status, since, limit }: { status: Status; since: number | null; limit: number }): Promise<{ rows: Row[]; more: boolean }> {
  const list = async (id: string): Promise<{ rows: Row[]; more: boolean }[]> => kind === "agents"
    ? Promise.all(storedStatuses(status, "interrupted").map(async asked => {
      const { items, more } = await readNewest(async options => only(await client.getAgent(id).listStreams({ ...options, status: asked as ListedStreamData["status"] | undefined }), run => status === ALL || statusOf(run) === status), run => run.startedAt, limit, since);
      return { more, rows: items.map(run => ({ key: run.id, owner: id, status: statusOf(run), startedAt: run.startedAt, durationMs: run.durationMs, tokens: run.directUsage.metrics.totalTokens.knownTotal, run })) };
    }))
    : [await readNewest(async options => only(await client.getGraph(id).runs.list({ ...options, status: storedStatuses(status)[0] as GraphRunData["status"] | undefined }), run => status === ALL || graphStatusOf(run) === status), run => run.createdAt, limit, since)]
      .map(({ items, more }) => ({ more, rows: items.map(run => ({ key: keyOf(run), owner: id, status: graphStatusOf(run), startedAt: run.createdAt, durationMs: endedAfter(run), tokens: null, run })) }));
  const lists = (await Promise.all(ids.map(list))).flat(), rows = newestFirst(lists.flatMap(list => list.rows));
  return { rows: rows.slice(0, limit), more: rows.length > limit || lists.some(list => list.more) };
}

export const runRoute = ({ owner, run }: Row): Route => "runId" in run ? { page: "graphs", graphId: owner, runId: run.runId } : { page: "agents", agentId: owner, threadId: run.threadId };
/** When a run that is over ended. A graph run is not written after that. */
export const endOf = ({ run }: Row): string => "runId" in run ? run.updatedAt : run.endedAt ?? run.startedAt;
export const newestFirst = (rows: readonly Row[]): Row[] => rows.toSorted((a, b) => b.startedAt.localeCompare(a.startedAt));
/** What storage calls a status: whether a run that is open there runs or was cut off depends on who holds it. */
const storedStatuses = (status: Status, ...open: string[]): (string | undefined)[] => status === ALL ? [undefined] : status === CUT_OFF || status === "running" ? ["running", ...open] : [status];
const endedAfter = ({ status, createdAt, updatedAt }: GraphRunData): number | null => status === "running" || status === "suspended" ? null : Date.parse(updatedAt) - Date.parse(createdAt);
function only<T>(page: Page<T>, keep: (item: T) => boolean): Page<T> { return { ...page, items: page.items.filter(keep) }; }
