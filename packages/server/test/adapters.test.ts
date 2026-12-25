import { afterEach, expect, test } from "vitest";
import { Hono } from "hono";
import { Agent, Controller } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { Beavory } from "../src/index.js";
import { BeavoryServer } from "../src/framework/hono.js";
import express from "express";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { BeavoryServer as ExpressServer } from "../src/framework/express.js";
import { BeavoryServerAdapter, type BeavoryRequestHandler } from "../src/index.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

test("Hono integration exposes prefixed APIs and OpenAPI alongside application routes", async () => {
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([{ text: "hello" }]) });
  const beavory = new Beavory({ agents: [agent] });
  cleanup.push(() => beavory.shutdown());
  expect(beavory.getAgent(agent.id)).toBe(agent);
  expect(() => beavory.getController(agent.id)).toThrow(expect.objectContaining({ code: "ControllerNotFound" }));
  // @ts-expect-error no Agent is registered as "missing"; at runtime it throws AgentNotFound
  expect(() => beavory.getAgent("missing")).toThrow();
  const app = new Hono(); app.get("/business", c => c.text("business"));
  const server = new BeavoryServer({ app, beavory, prefix: "/beavory" });
  cleanup.push(() => server.shutdown());
  expect(server.init()).toBe(server.init());
  await server.init();
  expect((await app.request("/business")).status).toBe(200);
  expect((await app.request("/api/agents")).status).toBe(404);
  expect((await (await app.request("/beavory/api/agents")).json())[0].id).toBe(agent.id);
  const doc = await (await app.request("/beavory/openapi.json")).json();
  expect(doc.openapi).toBe("3.1.0");
  expect(doc.paths["/beavory/api/agents/{agentId}/generate"].post.requestBody).toBeDefined();
  await server.shutdown();
  expect((await app.request("/beavory/api/agents")).status).toBe(503);
  expect((await app.request("/business")).status).toBe(200);
  expect((await agent.generate("direct SDK still works")).status).toBe("completed");
});

test("Express handles parsed JSON, unparsed JSON and streaming without owning the application", async () => {
  for (const parsed of [true, false]) {
    const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([{ text: "express answer" }, { text: "stream answer" }]) });
    const beavory = new Beavory({ agents: [agent] }); cleanup.push(() => beavory.shutdown());
    const app = express(); if (parsed) app.use(express.json());
    const seen: string[] = [];
    app.use((_, response, next) => { seen.push("auth"); response.setHeader("x-test", "application"); next(); });
    const adapter = new ExpressServer({ app, beavory, prefix: "/beavory" });
    cleanup.push(() => adapter.shutdown());
    await adapter.init();
    app.get("/business", (_, response) => { response.json({ business: true }); });
    const listener = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => listener.once("listening", resolve));
    cleanup.push(() => new Promise<void>((resolve, reject) => { listener.close(error => error ? reject(error) : resolve()); listener.closeAllConnections(); }));
    const address = listener.address(); if (!address || typeof address === "string") throw Error("No port");
    const url = `http://127.0.0.1:${address.port}`;
    const call = (path: string, value: unknown) => fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
    const generated = await call(`/beavory/api/agents/${agent.id}/generate`, { input: "hello" });
    expect(generated.headers.get("x-test")).toBe("application");
    const generatedText = await generated.text();
    expect(generated.status, generatedText).toBe(200);
    expect(generatedText).toContain("express answer");
    expect(JSON.parse(generatedText).status).toBe("completed");
    const response = await call(`/beavory/api/agents/${agent.id}/stream`, { input: "stream" });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(await response.text()).toContain("stream answer");
    expect(await (await fetch(url + "/business")).json()).toEqual({ business: true });
    expect(seen.length).toBe(3);
    if (!parsed) {
      const status = await new Promise((resolve, reject) => {
        const request = httpRequest(`${url}/beavory/api/agents/${agent.id}/generate`, {
          method: "POST", headers: { "content-type": "application/json", "content-length": 17 * 1024 * 1024 },
        }, response => { response.resume(); resolve(response.statusCode); });
        request.once("error", reject);
        request.end();
      });
      expect(status).toBe(413);
    }
    await adapter.shutdown();
    expect((await fetch(url + "/beavory/api/agents")).status).toBe(503);
    expect((await fetch(url + "/business")).status).toBe(200);
  }
});

test("custom adapters register once, keep shared runtime ownership, and preserve registration failure", async () => {
  class Custom extends BeavoryServerAdapter<{ calls: number; handler?: BeavoryRequestHandler }> {
    protected registerHandler(handler: BeavoryRequestHandler) { this.app.calls++; this.app.handler = handler; }
  }
  const beavory = new Beavory({ agents: [new Agent({ id: crypto.randomUUID(), model: new MockModel([]) })] });
  cleanup.push(() => beavory.shutdown());
  const a = { calls: 0, handler: undefined as BeavoryRequestHandler | undefined }, b = { ...a };
  const first = new Custom({ app: a, beavory }), second = new Custom({ app: b, beavory });
  cleanup.push(() => first.shutdown(), () => second.shutdown());
  await Promise.all([first.init(), first.init(), second.init()]);
  expect(a.calls).toBe(1);
  await first.shutdown();
  expect((await b.handler!(new Request("http://test/api/agents"))).status).toBe(200);
  await expect(first.init()).rejects.toMatchObject({ code: "Disposed" });
  const failure = new Error("framework registration failed");
  class Broken extends Custom { protected override registerHandler(): never { throw failure; } }
  const broken = new Broken({ app: { calls: 0 }, beavory });
  await expect(broken.init()).rejects.toBe(failure);
  await broken.shutdown();
  expect((await b.handler!(new Request("http://test/api/agents"))).status).toBe(200);
});

test("adapter shutdown during runtime initialization never registers a handler or disposes shared runtime", async () => {
  const gate = Promise.withResolvers<void>();
  const controller = new Controller({
    id: crypto.randomUUID(),
    agent: new Agent({ id: crypto.randomUUID(), model: new MockModel([]) }),
    plugins: [{ id: "gate", setup: async () => { await gate.promise; } }],
  });
  const beavory = new Beavory({ controllers: [controller] }); cleanup.push(() => beavory.shutdown());
  class Custom extends BeavoryServerAdapter<{ registrations: number }> {
    protected registerHandler() { this.app.registrations++; }
  }
  const app = { registrations: 0 };
  const adapter = new Custom({ app, beavory });
  const initialization = expect(adapter.init()).rejects.toMatchObject({ code: "Disposed" });
  const stopped = adapter.shutdown();
  gate.resolve();
  await initialization; await stopped;
  expect(app.registrations).toBe(0);
  expect(controller.isReady()).toBe(true);
});

test("adapter initialization preserves the original plugin failure and releases owned runtime resources", async () => {
  const failure = new Error("setup failure");
  const controller = new Controller({
    id: crypto.randomUUID(),
    agent: new Agent({ id: crypto.randomUUID(), model: new MockModel([]) }),
    plugins: [{ id: "failure", setup() { throw failure; } }],
  });
  const beavory = new Beavory({ controllers: [controller] }); cleanup.push(() => beavory.shutdown());
  const adapter = new BeavoryServer({ app: new Hono(), beavory });
  await expect(adapter.init()).rejects.toBe(failure);
  await adapter.shutdown();
  expect(controller.isReady()).toBe(false);
});

async function expressHost(configure: (app: ReturnType<typeof express>) => void = () => { }) {
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([{ text: "express answer" }]) });
  const beavory = new Beavory({ agents: [agent] }); cleanup.push(() => beavory.shutdown());
  const app = express(); configure(app);
  const adapter = new ExpressServer({ app, beavory, prefix: "/beavory" });
  cleanup.push(() => adapter.shutdown());
  await adapter.init();
  app.get("/business", (_, response) => { response.json({ business: true }); });
  const listener = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => listener.once("listening", resolve));
  cleanup.push(() => new Promise<void>((resolve, reject) => { listener.close(error => error ? reject(error) : resolve()); listener.closeAllConnections(); }));
  const address = listener.address(); if (!address || typeof address === "string") throw Error("No port");
  return { agent, port: address.port, url: `http://127.0.0.1:${address.port}` };
}

test("Express passes non-Beavory routes through and answers 400 to Beavory routes when the Host header is malformed", async () => {
  const { port } = await expressHost();
  const status = (path: string) => new Promise<number>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.end(`GET ${path} HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n`));
    let text = "";
    socket.setEncoding("utf8").on("data", chunk => { text += chunk; }).once("error", reject)
      .once("end", () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1])));
  });
  expect(await status("/business")).toBe(200);
  expect(await status("/beavory/api/agents")).toBe(400);
});

test("Express streams the request when middleware left a placeholder body without reading it", async () => {
  // body-parser 1.x (Express 4) sets req.body to {} when no parser read the body and leaves the stream unread.
  const { agent, url } = await expressHost(app => app.use((request, _, next) => { request.body ??= {}; next(); }));
  const response = await fetch(`${url}/beavory/api/agents/${agent.id}/generate`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "hello" }),
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  expect(text).toContain("express answer");
});
