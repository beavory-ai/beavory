import { expect, it } from "vitest";
import { parseRoute, routePath, type Route } from "../src/lib/route";

it("reads and writes the address of every page, any id included", () => {
  const routes: Route[] = [
    { page: "dashboard" }, { page: "tools" }, { page: "plugins" }, { page: "settings" }, { page: "traces" }, { page: "traces", filter: { kind: "graphs", status: "cut off" } },
    { page: "agents", agentId: null, threadId: null }, { page: "agents", agentId: "a/b ü?", threadId: null }, { page: "agents", agentId: "a", threadId: "x/y%" },
    { page: "graphs", graphId: null, runId: null }, { page: "graphs", graphId: "g", runId: "r/1" },
    { page: "datasets", datasetId: null }, { page: "datasets", datasetId: "a/b %" }, { page: "alerts" }, { page: "scorers" }, { page: "monitor" }, { page: "monitor", filter: { agent: "a&b", period: "30", scorer: "by x/y", result: "failed" } },
    { page: "experiments", datasetId: null, agentId: null, experimentId: null, baselineId: null }, { page: "experiments", datasetId: "a&b=/?", agentId: "x/y", experimentId: null, baselineId: null },
    { page: "experiments", datasetId: null, agentId: null, experimentId: "x/1 ü", baselineId: null }, { page: "experiments", datasetId: "d", agentId: "a", experimentId: "x", baselineId: "b&c=1/?" },
  ];
  for (const route of routes) expect(parseRoute(routePath(route))).toEqual(route);
});
it("opens the dashboard for an address it does not know, and survives a broken one", () => {
  expect(parseRoute("/")).toEqual({ page: "dashboard" });
  expect(parseRoute("/other")).toEqual({ page: "dashboard" });
  expect(parseRoute("/agents/%E0%A4%A/chats")).toEqual({ page: "agents", agentId: "%E0%A4%A", threadId: null });
  expect(parseRoute("/experiments?baseline=b")).toEqual({ page: "experiments", datasetId: null, agentId: null, experimentId: null, baselineId: null });
  expect(parseRoute("/traces?other=1")).toEqual({ page: "traces" });
});
