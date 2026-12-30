import { afterEach, expect, test, vi } from "vitest";
import { Agent, Controller, MemoryStorage, defineRecord, BeavoryError, type AgentStorage, type Plugin } from "@beavory/core";
import { z } from "zod";
import { MockModel } from "@beavory/core/testing";
import { start } from "./helpers.js";

let host: Awaited<ReturnType<typeof start>> | undefined;
afterEach(async () => { await host?.server.shutdown(); host = undefined; });
const auth = {
  provider: { async authenticate(request: Request) { const id = request.headers.get("x-user"); return id ? { id } : null; } },
  scope: (user: { id: string }) => ({ userId: user.id }),
};
async function request(user: string, path: string, method = "GET", body?: unknown) {
  const response = await fetch(host!.url + path, { method, headers: { "x-user": user, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, data: response.status === 204 ? undefined : await response.json() };
}
async function setup(plugins: readonly Plugin[] = [], storage?: AgentStorage) {
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([{ text: "one" }, { text: "two" }]) });
  const notes = defineRecord({ namespace: "notes", schema: z.object({ secret: z.boolean().optional() }) });
  const controller = new Controller({ id: crypto.randomUUID(), agent, plugins, records: [notes], storage });
  host = await start({ controllers: [controller], server: { auth } });
  return { path: `/api/agents/${agent.id}`, controller, agent };
}

test("mandatory scope controls Session creation, filtered paging, cached and cold ID access", async () => {
  const { path } = await setup();
  const a = await request("alice", path + "/sessions", "POST", { scope: { project: "notes" } });
  expect(a.status).toBe(201);
  expect(a.data.scope).toEqual({ userId: "alice", project: "notes" });
  await request("bob", path + "/sessions", "POST", {});
  const listed = await request("bob", path + "/sessions?limit=1");
  expect(listed.data.items).toHaveLength(1);
  expect(listed.data.items[0].scope).toEqual({ userId: "bob" });
  const sessionPath = path + "/sessions/" + a.data.id;
  for (const suffix of ["", "/state", "/threads", "/state/stream"]) {
    const response = await fetch(host!.url + sessionPath + suffix, { headers: { "x-user": "bob" } });
    expect(response.status, suffix).toBe(404);
    await response.body?.cancel();
  }
  expect((await request("alice", sessionPath)).status).toBe(200);
  await request("alice", sessionPath + "/dispose", "POST", {});
  expect((await request("bob", sessionPath)).status).toBe(404);
  expect((await request("alice", sessionPath)).status).toBe(200);
  expect((await request("alice", path + "/sessions", "POST", { scope: { userId: "bob" } })).status).toBe(403);
  const forged = encodeURIComponent(JSON.stringify({ userId: "alice" }));
  expect((await request("bob", path + "/sessions?scope=" + forged)).status).toBe(403);
  // Session reads take ?scope like the list: a conflict with the authenticated scope is 403, a narrower one filters.
  expect((await request("bob", sessionPath + "?scope=" + forged)).status).toBe(403);
  expect((await request("alice", sessionPath + "?scope=" + forged)).status).toBe(200);
  const otherProject = encodeURIComponent(JSON.stringify({ project: "mail" }));
  expect((await request("alice", sessionPath + "/state?scope=" + otherProject)).status).toBe(404);
});

test("cold Session restoration checks the request scope before resolving the model", async () => {
  const backend = await new MemoryStorage().state();
  const { path, controller } = await setup([], { state: async () => backend });
  const session = await controller.createSession({ scope: { userId: "alice" } });
  await session.dispose();
  const restore = vi.spyOn(controller, "getSession").mockRejectedValue(
    new BeavoryError("ModelContextIncompatible", "Session model connection changed"),
  );
  try {
    const response = await request("alice", path + "/sessions/" + session.id);
    expect(response.status).toBe(409);
    expect(restore).toHaveBeenCalledWith(session.id, { scope: { userId: "alice" } });
  } finally { await host?.server.shutdown(); await backend.close(); }
});

test("records cannot cross mandatory scope via IDs, lists or forged payloads", async () => {
  const { path } = await setup();
  const record = await request("alice", path + "/records/notes", "POST", { data: { secret: true } });
  expect(record.data.scope).toEqual({ userId: "alice" });
  expect((await request("bob", path + "/records/notes")).data.items).toEqual([]);
  expect((await request("bob", path + "/records/notes/" + record.data.id)).status).toBe(404);
  expect((await request("bob", path + "/records/notes", "POST", { scope: { userId: "alice" }, data: {} })).status).toBe(403);
});

test("Thread selection and writes inherit the authorized Session boundary", async () => {
  const { path } = await setup();
  const a = (await request("alice", path + "/sessions", "POST", {})).data;
  const b = (await request("bob", path + "/sessions", "POST", {})).data;
  const ap = path + "/sessions/" + a.id, bp = path + "/sessions/" + b.id;
  const thread = (await request("alice", ap + "/threads", "POST", {})).data;
  expect(thread.scope).toEqual({ userId: "alice" });
  expect((await request("bob", bp + "/thread", "PUT", { threadId: thread.id })).status).toBe(404);
  expect((await request("bob", bp + "/threads/" + thread.id + "/history")).status).toBe(404);
  expect((await request("bob", bp + "/threads/" + thread.id, "PATCH", { title: "stolen" })).status).toBe(404);
  expect((await request("bob", bp + "/threads/" + thread.id + "?permanent=true", "DELETE")).status).toBe(404);
});

test("a caller lists the Agent's executions of its own scope only", async () => {
  const { path } = await setup();
  for (const user of ["alice", "bob"]) {
    const session = path + "/sessions/" + (await request(user, path + "/sessions", "POST", {})).data.id;
    await request(user, session + "/threads", "POST", {});
    expect((await request(user, session + "/follow-up", "POST", { input: "hello" })).status).toBe(202);
    await expect.poll(async () => (await request(user, session + "/state")).data.status).not.toBe("running");
  }
  const { items } = (await request("alice", path + "/streams")).data;
  expect(items).toEqual([expect.objectContaining({ scope: { userId: "alice" }, agentId: expect.any(String), owned: expect.any(Boolean) })]);
  expect((await request("alice", path + "/streams?status=running")).data.items).toEqual([]);
  expect((await request("alice", path + "/streams?scope=" + encodeURIComponent(JSON.stringify({ userId: "bob" })))).status).toBe(403);
  expect((await request("alice", path + "/streams?agentId=other")).status).toBe(400);
});
