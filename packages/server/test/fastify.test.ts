import fastify from "fastify";
import { expect, test } from "vitest";
import { Agent, Controller } from "@tessar/core";
import { ScriptedProvider } from "@tessar/core/testing";
import { TessarClient } from "@tessar/client";
import { TessarServer } from "../src/framework/fastify.js";
import { Tessar } from "../src/index.js";

test("mounts native routes under the app's prefix and preserves host ownership", async () => {
  const app = fastify({ bodyLimit: 128 });
  const model = new ScriptedProvider([{ text: "done" }]);
  const agent = new Agent({ id: "assistant", model });
  const tessar = new Tessar({ agents: [agent], server: {
    fastifyOptions: { bodyLimit: 1024 },
    configure() { throw Error("Self-host configuration must not run inside the application"); },
  } });
  let server: TessarServer | undefined;
  app.get("/business", async () => ({ business: true }));
  app.register(async scope => {
    scope.addHook("onRequest", async (request, reply) => {
      if (request.headers.authorization !== "Bearer local") return reply.code(401).send({ denied: true });
    });
    server = new TessarServer({ app: scope, tessar, prefix: "/tessar" });
    expect(server.init()).toBe(server.init());
    await server.init();
  }, { prefix: "/v1" });
  const base = "/v1/tessar";
  const headers = { authorization: "Bearer local" };
  try {
    expect((await app.inject(base + "/api/agents")).statusCode).toBe(401);
    expect(app.server.listening).toBe(false);
    expect((await app.inject({ url: base + "/api/agents", headers })).json()).toMatchObject([{ id: agent.id }]);
    const doc = (await app.inject({ url: base + "/openapi.json", headers })).json();
    expect(doc.paths[base + "/api/agents"]).toBeDefined();
    const oversized = await app.inject({ method: "POST", url: base + "/api/agents/assistant/generate", headers, payload: { input: "x".repeat(256) } });
    expect(oversized.statusCode).toBe(413);
    expect(model.calls).toHaveLength(0);
    await server!.shutdown();
    expect((await app.inject({ url: base + "/api/agents", headers })).statusCode).toBe(503);
    expect((await app.inject("/business")).json()).toEqual({ business: true });
    expect((await agent.generate("SDK still works")).status).toBe("completed");
  } finally { await app.close(); await tessar.shutdown(); }
});

test("application shutdown closes mounted Tessar SSE without disposing the runtime", async () => {
  const app = fastify();
  const controller = new Controller({ id: "main", agent: new Agent({ id: "assistant", model: new ScriptedProvider([]) }) });
  const tessar = new Tessar({ controllers: [controller] });
  const server = new TessarServer({ app, tessar, prefix: "/tessar" });
  await server.init();
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const agent = new TessarClient({ baseURL: url + "/tessar" }).getAgent("assistant");
    expect((await agent.info()).links).toEqual({ sessions: "/tessar/api/agents/assistant/sessions" });
    const session = await agent.sessions.create();
    await session.thread.create();
    const stream = await fetch(`${url}/tessar/api/agents/assistant/sessions/${session.id}/state/stream`);
    const reader = stream.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    const ended = reader.read().then(result => result.done, () => true);
    await app.close();
    expect(await ended).toBe(true);
    expect(controller.isReady()).toBe(true);
  } finally { await server.shutdown(); await app.close(); await tessar.shutdown(); }
});

test("routes IDs longer than the app's Fastify parameter limit, and leaves unknown paths to the app", async () => {
  const id = "assistant-" + "a".repeat(110);
  const app = fastify();
  app.setNotFoundHandler(async (_request, reply) => reply.code(404).send({ app: "not found" }));
  const tessar = new Tessar({ agents: [new Agent({ id, model: new ScriptedProvider([{ text: "long" }]) })] });
  const server = new TessarServer({ app, tessar, prefix: "/tessar" });
  await server.init();
  try {
    const described = await app.inject("/tessar/api/agents/" + id);
    expect(described.statusCode, described.body).toBe(200);
    expect(described.json()).toMatchObject({ id });
    expect((await app.inject({ method: "HEAD", url: "/tessar/api/agents/" + id })).statusCode).toBe(200);
    const generated = await app.inject({ method: "POST", url: `/tessar/api/agents/${id}/generate`, payload: { input: "hi" } });
    expect(generated.statusCode, generated.body).toBe(200);
    expect(generated.json()).toMatchObject({ status: "completed" });
    expect((await app.inject({ method: "POST", url: `/tessar/api/agents/${id}/generate`, headers: { "content-type": "text/plain" }, payload: "{}" })).statusCode).toBe(415);
    expect((await app.inject("/tessar/api/agents/missing-" + "b".repeat(110))).json()).toMatchObject({ error: { code: "NotFound" } });
    expect((await app.inject("/tessar/api/nope/" + "c".repeat(110) + "/x")).json()).toEqual({ app: "not found" });
  } finally { await server.shutdown(); await app.close(); await tessar.shutdown(); }
});

test("leaves unknown /api paths to the app even when its Fastify parameter limit adds Tessar's wildcard", async () => {
  const id = "assistant-" + "a".repeat(110);
  const app = fastify();
  app.setNotFoundHandler(async (_request, reply) => reply.code(404).send({ app: "not found" }));
  const tessar = new Tessar({ agents: [new Agent({ id, model: new ScriptedProvider([{ text: "long" }]) })] });
  const server = new TessarServer({ app, tessar });
  await server.init();
  const upload = { method: "POST" as const, url: "/api/business/upload", headers: { "content-type": "text/plain" }, payload: "x" };
  try {
    const unknown = await app.inject(upload);
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(unknown.json()).toEqual({ app: "not found" });
    expect((await app.inject("/api/agents/" + id)).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/agents/${id}/generate`, headers: { "content-type": "text/plain" }, payload: "{}" })).statusCode).toBe(415);
    await server.shutdown();
    const closed = await app.inject(upload);
    expect(closed.statusCode, closed.body).toBe(404);
    expect(closed.json()).toEqual({ app: "not found" });
    expect((await app.inject("/api/agents/" + id)).statusCode).toBe(503);
  } finally { await server.shutdown(); await app.close(); await tessar.shutdown(); }
});
