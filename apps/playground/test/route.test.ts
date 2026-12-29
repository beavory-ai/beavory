import { expect, it } from "vitest";
import { parseRoute, routePath } from "../src/lib/route";

it("reads and writes the address, any id included", () => {
  for (const route of [{ agentId: null, threadId: null }, { agentId: "a/b ü", threadId: null }, { agentId: "a", threadId: "x/y%" }])
    expect(parseRoute(routePath(route))).toEqual(route);
  expect(parseRoute("/agents/%E0%A4%A/chats")).toEqual({ agentId: "%E0%A4%A", threadId: null });
  expect(parseRoute("/other")).toEqual({ agentId: null, threadId: null });
});
it("every other page has its own address", () => {
  for (const page of ["tools", "traces", "approvals"]) expect(parseRoute("/" + page)).toEqual({ agentId: null, threadId: null, page });
  expect(routePath({ agentId: "support", threadId: "t", page: "tools" })).toBe("/tools");
});
