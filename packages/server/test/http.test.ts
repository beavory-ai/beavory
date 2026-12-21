import { afterEach, expect, test, vi } from "vitest";
import { start } from "./helpers.js";
import { Tessar } from "../src/index.js";
import { Agent, Controller, createMemoryBackend, defineRecord, defineTool, type PluginContext } from "@tessar/core";
import { z } from "zod";
import { ScriptedProvider } from "@tessar/core/testing";
import { Graph, MemoryGraphStore, last } from "@tessar/graph";
let server: { shutdown(): Promise<void> };
afterEach(async () => { await server?.shutdown(); });

test("HTTP creation and registration reject dot-segment resource IDs", async () => {
  const agent = new Agent({ id: "assistant", model: new ScriptedProvider([]) });
  const controller = new Controller({ id: "controller", agent });
  const host = await start({ controllers: [controller] }); server = host.server;
  const create = vi.spyOn(controller, "createSession").mockRejectedValue(new Error("Unexpected Session creation"));
  for (const body of [{ id: "." }, { id: ".." }, { threadId: ".." }]) {
    expect(await host.request("/api/agents/assistant/sessions", "POST", body))
      .toMatchObject({ status: 400, data: { error: { code: "InvalidRequest" } } });
  }
  expect(create).not.toHaveBeenCalled();
  const invalid = expect.objectContaining({ code: "InvalidConfiguration" });
  const invalidAgent = new Agent({ id: ".", model: new ScriptedProvider([]) });
  const invalidController = new Controller({ id: "invalid", agent: invalidAgent });
  try {
    expect(() => new Tessar({ agents: [invalidAgent] })).toThrow(invalid);
    expect(() => new Tessar({ controllers: [invalidController] })).toThrow(invalid);
    expect(() => new Tessar({ graphs: [{ graph: new Graph({ id: "..", state: { value: last(z.number().optional()) } }), store: new MemoryGraphStore() }] }))
      .toThrow(invalid);
  } finally { await invalidController.dispose(); }
});

test("Session and Thread routes retain SDK shapes and selection across HTTP requests", async () => {
  const host = await start(); server = host.server;
  const { request } = host;
  const { data: [agent] } = await request("/api/agents");
  const c = `/api/agents/${agent.id}`;
  expect(agent.links).toEqual({ sessions: c + "/sessions" });
  expect(agent).not.toHaveProperty("controllerId");
  const created = await request(c + "/sessions", "POST", { metadata: { tab: "one" } });
  expect(created.status).toBe(201);
  const s = c + "/sessions/" + created.data.id;
  const thread = await request(s + "/threads", "POST", { title: "Example" });
  expect(thread.status).toBe(201);
  expect((await request(s)).data.selectedThreadId).toBe(thread.data.id);
  expect((await request(s + "/threads")).data.items).toHaveLength(1);
  expect((await request(s + "/threads/" + thread.data.id + "/turns")).data).toEqual({ items: [], nextCursor: null });
  const other = (await request(s + "/threads", "POST", {})).data;
  expect((await request(s + "/thread", "PUT", { threadId: thread.data.id })).data.id).toBe(thread.data.id);
  expect((await request(s + "/threads/" + thread.data.id, "PATCH", { title: "Renamed" })).status).toBe(204);
  expect((await request(s + "/threads/" + other.id + "?permanent=true", "DELETE")).status).toBe(409);
  expect((await request(s + "/threads/" + other.id, "DELETE")).status).toBe(204);
  expect((await request(s + "/threads/" + other.id + "?permanent=true", "DELETE")).status).toBe(204);
  expect((await request(s + "/threads/" + other.id)).status).toBe(404);
  expect((await request(s + "/threads")).data.items).toHaveLength(1);
  expect((await request(s + "/queue")).data).toEqual({ count: 0, isEmpty: true });
  expect((await request(s + "/dispose", "POST", {})).status).toBe(204);
  expect((await request(s + "/close", "POST", {})).status).toBe(404);
  expect((await request(s)).data.selectedThreadId).toBe(thread.data.id);
  expect((await request(s + "/threads?limit=oops")).status).toBe(400);
  expect((await request(s + "/threads?cursor=oops")).status).toBe(400);
  expect((await request(c + "/sessions/missing")).status).toBe(404);
  expect((await request(c + "/sessions", "POST", { unknown: true })).status).toBe(400);
});

test("records append/get/list through registered definitions; unregistered namespaces answer 404", async () => {
  const notes = defineRecord({ namespace: "notes", schema: z.object({ text: z.string(), pinned: z.boolean().default(false) }) });
  const agent = new Agent({ id: "notes-agent", model: new ScriptedProvider([]) });
  const host = await start({ controllers: [new Controller({ id: "notes-controller", agent, records: [notes] })] }); server = host.server;
  const { request } = host;
  const path = `/api/agents/${agent.id}/records/notes`;
  const created = await request(path, "POST", { data: { text: "note" } });
  expect(created.status).toBe(201);
  expect(created.data.data).toEqual({ text: "note", pinned: false });
  expect((await request(path + "/" + created.data.id)).data).toEqual(created.data);
  expect((await request(path)).data.items).toEqual([created.data]);
  expect((await request(path + "/missing")).status).toBe(404);
  expect(await request(path, "POST", { data: { text: 1 } })).toMatchObject({
    status: 400, data: { error: { code: "InvalidData", message: "record does not match its schema: text: expected string" } },
  });
  const unregistered = `/api/agents/${agent.id}/records/other`;
  for (const [url, method, body] of [[unregistered, "POST", { data: {} }], [unregistered, "GET"], [unregistered + "/x", "GET"]] as const)
    expect(await request(url, method, body)).toMatchObject({ status: 404, data: { error: { code: "NotFound" } } });
  expect((await request(path)).data.items).toHaveLength(1);
});

test("records stay served after a defining plugin detaches; drifted stored rows answer 500", async () => {
  const notes = defineRecord({ namespace: "notes", schema: z.object({ text: z.string() }) });
  const backend = createMemoryBackend();
  const definer = (id: string) => ({ id, setup(tessar: PluginContext) { tessar.storage.records.define(notes); } });
  const agent = new Agent({ id: "drift-agent", model: new ScriptedProvider([]) });
  const controller = new Controller({ id: "drift-controller", agent, plugins: [
    { id: "storage", setup(tessar: PluginContext) { tessar.storage.register(backend); } }, definer("first"), definer("second"),
  ] });
  const host = await start({ controllers: [controller] }); server = host.server;
  const path = `/api/agents/${agent.id}/records/notes`;
  await controller.plugins.detach("first");
  const created = await host.request(path, "POST", { data: { text: "kept" } });
  expect(created.status).toBe(201);
  expect((await host.request(path + "/" + created.data.id)).data).toEqual(created.data);
  await backend.records.append({ namespace: "notes", id: "drifted", data: { text: 7 } });
  const logged = vi.spyOn(console, "error").mockImplementation(() => { });
  try {
    for (const url of [path, path + "/drifted"])
      expect(await host.request(url)).toMatchObject({ status: 500, data: { error: { message: "Runtime request failed" } } });
    expect(logged).toHaveBeenCalledTimes(2);
  } finally { logged.mockRestore(); }
  expect((await backend.records.get("notes", "drifted"))?.data).toEqual({ text: 7 });
});

test("malformed wire fields return 400 before persisting or executing", async () => {
  const host = await start(); server = host.server;
  const { data: [agent] } = await host.request("/api/agents");
  const c = `/api/agents/${agent.id}`;
  expect((await host.request(c + "/sessions", "POST", { metadata: "malformed" })).status).toBe(400);
  expect((await host.request(c + "/sessions")).data.items).toHaveLength(0);
  const { data: session } = await host.request(c + "/sessions", "POST", {});
  const s = c + "/sessions/" + session.id;
  expect((await host.request(s + "/threads", "POST", { messages: null })).status).toBe(400);
  expect((await host.request(s + "/threads")).data.items).toHaveLength(0);
  await host.request(s + "/threads", "POST", {});
  for (const [path, value] of [
    [`/api/agents/${agent.id}/generate`, { input: null }],
    [`/api/agents/${agent.id}/generate`, { input: "test", options: { context: null } }],
    [s + "/follow-up", { input: null }], [s + "/resume", {}], [s + "/recover", {}],
    [c + "/sessions", { model: "not-a-reference" }],
  ] as const) expect((await host.request(path, "POST", value)).status).toBe(400);
  expect((await host.request(s + "/model", "PUT", { modelId: "test", options: [] })).status).toBe(400);
  expect((await host.request(s + "/threads/x?permanent=yes", "DELETE")).status).toBe(400);
});

test("history accepts the public atCheckpointId selector and rejects invented query fields", async () => {
  const host = await start(); server = host.server;
  const { data: [agent] } = await host.request("/api/agents");
  const c = `/api/agents/${agent.id}`;
  const { data: session } = await host.request(c + "/sessions", "POST", {});
  const s = c + "/sessions/" + session.id;
  const { data: thread } = await host.request(s + "/threads", "POST", {});
  const t = s + "/threads/" + thread.id;
  const { data: initial } = await host.request(t + "/snapshot");
  await host.request(s + "/follow-up", "POST", { input: "hello" });
  await expect.poll(async () => (await host.request(s + "/state")).data.status).toBe("completed");
  const earlier = await host.request(t + "/history?atCheckpointId=" + initial.id);
  expect(earlier.status).toBe(200);
  expect(earlier.data.items).toHaveLength(0);
  expect((await host.request(t + "/history?pinnedPage=garbage")).status).toBe(400);
});

test("invalidated and explicitly closed Session subscriptions end, and reconnect restores current state", async () => {
  const controller = new Controller({ id: crypto.randomUUID(), agent: new Agent({ id: crypto.randomUUID(), model: new ScriptedProvider([]) }) });
  const host = await start({ agents: [], controllers: [controller] }); server = host.server;
  const c = `/api/agents/${controller.agent.id}`;
  const { data: session } = await host.request(c + "/sessions", "POST", {});
  const s = c + "/sessions/" + session.id;
  await host.request(s + "/threads", "POST", {});
  const reader = (await fetch(host.url + s + "/state/stream")).body!.getReader();
  await reader.read();
  const external = (await controller.getSession(session.id))!;
  const replacement = await external.thread.create();
  expect((await host.request(s + "/follow-up", "POST", { input: "stale" })).status).toBe(409);
  expect((await reader.read()).done).toBe(true);
  expect((await host.request(s)).data.selectedThreadId).toBe(replacement.id);
  const fresh = (await fetch(host.url + s + "/state/stream")).body!.getReader();
  expect(new TextDecoder().decode((await fresh.read()).value)).toContain(replacement.id);
  await host.request(s + "/dispose", "POST", {});
  let next = await fresh.read();
  while (!next.done) next = await fresh.read();
  expect(next.done).toBe(true);
  await external.dispose();
});

test("GET routes without query parameters reject unknown ones with 400", async () => {
  const host = await start(); server = host.server;
  const { request } = host;
  const { data: [agent] } = await request("/api/agents");
  const c = `/api/agents/${agent.id}`;
  const s = c + "/sessions/" + (await request(c + "/sessions", "POST", {})).data.id;
  const t = s + "/threads/" + (await request(s + "/threads", "POST", {})).data.id;
  for (const path of ["/api/agents", c, c + "/tools", s, s + "/queue", s + "/model", s + "/models", s + "/state", s + "/state/stream", t, t + "/snapshot"])
    expect((await request(path + "?unknown=1")).status, path).toBe(400);
});

test("POST, PUT and PATCH routes reject unknown query parameters with 400 before acting", async () => {
  const host = await start(); server = host.server;
  const { request } = host;
  const { data: [agent] } = await request("/api/agents");
  const c = `/api/agents/${agent.id}`;
  expect((await request(c + "/sessions?unknown=1", "POST", {})).status).toBe(400);
  expect((await request(c + "/sessions?limit=1")).data.items).toHaveLength(0);
  const s = c + "/sessions/" + (await request(c + "/sessions", "POST", {})).data.id;
  const t = s + "/threads/" + (await request(s + "/threads", "POST", {})).data.id;
  for (const [path, method] of [[s + "/dispose", "POST"], [s + "/model", "PUT"], [t, "PATCH"]] as const)
    expect((await request(path + "?unknown=1", method, {})).status, path).toBe(400);
  expect((await request(s)).status).toBe(200);
});

test("Agent descriptors carry contextJsonSchema and tool descriptors every schema the tool declares", async () => {
  const typed = new Agent({ id: "typed-context", model: new ScriptedProvider([]), contextSchema: z.object({ tenant: z.string() }) });
  const plain = new Agent({ id: "plain-context", model: new ScriptedProvider([]) });
  const ask = defineTool({
    name: "ask", description: "Ask", inputSchema: z.object({ q: z.string() }), outputSchema: z.object({ a: z.string() }),
    contextSchema: z.object({ tenant: z.string() }), progressSchema: z.object({ step: z.number() }),
    payloadSchema: z.object({ question: z.string() }), responseSchema: z.boolean(),
    execute: (_input, context) => context.suspend({ question: "?" }), resume: answer => ({ a: String(answer) }),
  });
  const tooled = new Agent({ id: "tooled", model: new ScriptedProvider([]), contextSchema: z.object({ tenant: z.string() }), tools: { ask } });
  const host = await start({ agents: [typed, plain, tooled] }); server = host.server;
  expect((await host.request("/api/agents/typed-context")).data.contextJsonSchema)
    .toMatchObject({ type: "object", properties: { tenant: { type: "string" } }, required: ["tenant"] });
  expect((await host.request("/api/agents/plain-context")).data).toMatchObject({ contextJsonSchema: null });
  expect((await host.request("/api/agents")).data.map((agent: { contextJsonSchema: unknown }) => agent.contextJsonSchema))
    .toEqual([typed.contextJsonSchema, null, tooled.contextJsonSchema]);
  expect((await host.request("/api/agents/tooled/tools")).data).toEqual([{
    name: "ask", description: "Ask", inputJsonSchema: ask.inputJsonSchema, outputJsonSchema: ask.outputJsonSchema,
    progressJsonSchema: ask.progressJsonSchema, contextJsonSchema: ask.contextJsonSchema,
    payloadJsonSchema: ask.payloadJsonSchema, responseJsonSchema: ask.responseJsonSchema,
  }]);
  expect(ask.progressJsonSchema).toMatchObject({ properties: { step: { type: "number" } } });
  expect(ask.responseJsonSchema).toMatchObject({ type: "boolean" });
});
