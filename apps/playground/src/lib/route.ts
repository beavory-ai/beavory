/** What the address of the page names. */
export type Route =
  | { page: "dashboard" | "scorers" | "monitor" | "tools" | "plugins" | "settings" }
  /** No agent: the one that is open, or the first. No thread: a new chat. */
  | { page: "agents"; agentId: string | null; threadId: string | null }
  | { page: "graphs"; graphId: string | null; runId: string | null }
  | { page: "traces"; filter?: TraceFilter }
  | { page: "datasets"; datasetId: string | null }
  /** The list, of one dataset if it is named. An experiment and a baseline together are a comparison. */
  | { page: "experiments"; datasetId: string | null; experimentId: string | null; baselineId: string | null };
export type PageId = Route["page"];
/** What the list starts with; the page checks the values. */
export interface TraceFilter { kind?: string; status?: string; period?: string }

const CHATS = "chats", RUNS = "runs", DATASET = "dataset", BASELINE = "baseline", FILTERS = ["kind", "status", "period"] as const;

/** `address` is the path with its query. Anything unknown opens the dashboard. */
export function parseRoute(address: string): Route {
  const [path = "", search] = address.split(/\?(.*)/s, 2);
  const [page, id, list, item] = path.split("/").filter(Boolean).map(decode);
  switch (page) {
    case "scorers":
    case "monitor":
    case "tools":
    case "plugins":
    case "settings": return { page };
    case "agents": return { page, agentId: id ?? null, threadId: list === CHATS && item ? item : null };
    case "graphs": return { page, graphId: id ?? null, runId: list === RUNS && item ? item : null };
    case "traces": {
      const query = new URLSearchParams(search), filter = Object.fromEntries(FILTERS.flatMap(key => query.has(key) ? [[key, query.get(key)!]] : []));
      return Object.keys(filter).length ? { page, filter } : { page };
    }
    case "datasets": return { page, datasetId: id ?? null };
    case "experiments": {
      const query = new URLSearchParams(search);
      return { page, datasetId: query.get(DATASET), experimentId: id ?? null, baselineId: id === undefined ? null : query.get(BASELINE) };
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
    case "datasets": return path("datasets", route.datasetId);
    case "experiments": {
      const { datasetId, experimentId, baselineId } = route;
      const query = new URLSearchParams({ ...(datasetId === null ? {} : { [DATASET]: datasetId }), ...(baselineId === null ? {} : { [BASELINE]: baselineId }) }).toString();
      return path("experiments", experimentId) + (query && "?" + query);
    }
    default: return "/" + route.page;
  }
}
function path(page: string, id: string | null, list = "", item: string | null = null): string {
  return "/" + (id === null ? [page] : item === null ? [page, id] : [page, id, list, item]).map(encodeURIComponent).join("/");
}
/** A half-written `%` in the address is not worth an error page. */
function decode(segment: string): string { try { return decodeURIComponent(segment); } catch { return segment; } }
