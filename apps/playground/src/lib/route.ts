/** What the address of the page names. */
export type Route =
  | { page: "dashboard" | "tools" | "plugins" | "settings" }
  /** No agent: the one that is open, or the first. No thread: a new chat. */
  | { page: "agents"; agentId: string | null; threadId: string | null }
  | { page: "graphs"; graphId: string | null; runId: string | null }
  | { page: "traces"; filter?: TraceFilter }
  /** An experiment and a baseline together are a comparison. */
  | { page: "datasets"; datasetId: string | null; view: "cases" | "experiments"; experimentId: string | null; baselineId: string | null };
export type PageId = Route["page"];
/** What the list starts with; the page checks the values. */
export interface TraceFilter { kind?: string; status?: string; period?: string }

const CHATS = "chats", RUNS = "runs", EXPERIMENTS = "experiments", BASELINE = "baseline", FILTERS = ["kind", "status", "period"] as const;

/** `address` is the path with its query. Anything unknown opens the dashboard. */
export function parseRoute(address: string): Route {
  const [path = "", search] = address.split(/\?(.*)/s, 2);
  const [page, id, list, item] = path.split("/").filter(Boolean).map(decode);
  switch (page) {
    case "tools":
    case "plugins":
    case "settings": return { page };
    case "agents": return { page, agentId: id ?? null, threadId: list === CHATS && item ? item : null };
    case "graphs": return { page, graphId: id ?? null, runId: list === RUNS && item ? item : null };
    case "traces": {
      const query = new URLSearchParams(search), filter = Object.fromEntries(FILTERS.flatMap(key => query.has(key) ? [[key, query.get(key)!]] : []));
      return Object.keys(filter).length ? { page, filter } : { page };
    }
    case "datasets": {
      if (list !== EXPERIMENTS) return { page, datasetId: id ?? null, view: "cases", experimentId: null, baselineId: null };
      return { page, datasetId: id!, view: "experiments", experimentId: item ?? null, baselineId: item === undefined ? null : new URLSearchParams(search).get(BASELINE) };
    }
    default: return { page: "dashboard" };
  }
}
export function routePath(route: Route): string {
  switch (route.page) {
    case "dashboard": return "/";
    case "agents": return path("agents", route.agentId, CHATS, route.threadId);
    case "graphs": return path("graphs", route.graphId, RUNS, route.runId);
    case "traces": return "/traces" + (route.filter ? "?" + new URLSearchParams({ ...route.filter }) : "");
    case "datasets": {
      const { datasetId, view, experimentId, baselineId } = route, list = path("datasets", datasetId, EXPERIMENTS, experimentId);
      if (view === "cases" || datasetId === null) return path("datasets", datasetId, EXPERIMENTS, null);
      return experimentId === null ? `${list}/${EXPERIMENTS}` : baselineId === null ? list : `${list}?${new URLSearchParams({ [BASELINE]: baselineId })}`;
    }
    default: return "/" + route.page;
  }
}
function path(page: string, id: string | null, list: string, item: string | null): string {
  return "/" + (id === null ? [page] : item === null ? [page, id] : [page, id, list, item]).map(encodeURIComponent).join("/");
}
/** A half-written `%` in the address is not worth an error page. */
function decode(segment: string): string { try { return decodeURIComponent(segment); } catch { return segment; } }
