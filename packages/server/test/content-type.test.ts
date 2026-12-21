import { afterEach, expect, test } from "vitest";
import express from "express";
import fastify from "fastify";
import { Hono } from "hono";
import { createAdaptorServer } from "@hono/node-server";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { Agent } from "@tessar/core";
import { ScriptedProvider } from "@tessar/core/testing";
import { Tessar } from "../src/index.js";
import { TessarServer as HonoServer } from "../src/framework/hono.js";
import { TessarServer as ExpressServer } from "../src/framework/express.js";
import { TessarServer as FastifyServer } from "../src/framework/fastify.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function listening(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Expected a TCP listener");
  return `http://127.0.0.1:${address.port}`;
}

const hosts: Record<string, (tessar: Tessar<any, any, any, any>) => Promise<string>> = {
  async standalone(tessar) { const host = await tessar.listen(0); cleanup.push(host.shutdown); return host.url; },
  async fastify(tessar) {
    const app = fastify(); const server = new FastifyServer({ app, tessar }); await server.init();
    cleanup.push(() => app.close());
    return app.listen({ host: "127.0.0.1", port: 0 });
  },
  async express(tessar) {
    // A form parser registered by the application must not turn a form post into a Tessar request.
    const app = express(); app.use(express.json(), express.urlencoded({ extended: false }), express.text());
    const server = new ExpressServer({ app, tessar }); await server.init(); cleanup.push(() => server.shutdown());
    return listening(createServer(app));
  },
  async hono(tessar) {
    const app = new Hono(); const server = new HonoServer({ app, tessar }); await server.init();
    cleanup.push(() => server.shutdown());
    return listening(createAdaptorServer({ fetch: app.fetch, overrideGlobalObjects: false }) as Server);
  },
};

test.each(Object.keys(hosts))("%s answers 415 to non-JSON writes before authentication", async name => {
  const model = new ScriptedProvider([{ text: "a" }, { text: "b" }, { text: "c" }]);
  let authenticated = 0;
  const tessar = new Tessar({
    agents: [new Agent({ id: "assistant", model })],
    server: { auth: { provider: { async authenticate() { authenticated++; return { id: "alice" }; } } } },
  });
  cleanup.push(() => tessar.shutdown());
  const url = await hosts[name]!(tessar);
  const post = (contentType: string | undefined, body: string | undefined = '{"input":"hi"}') =>
    fetch(url + "/api/agents/assistant/generate", { method: "POST", body, headers: contentType ? { "content-type": contentType } : {} });
  for (const contentType of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", undefined]) {
    const response = await post(contentType, contentType?.startsWith("application/x-www") ? "input=hi" : undefined);
    expect(response.status, String(contentType)).toBe(415);
    expect(await response.json()).toMatchObject({ error: { code: "UnsupportedMediaType" } });
  }
  const bodyless = await fetch(url + "/api/agents/assistant/streams/missing/abort", { method: "POST" });
  expect(bodyless.status).toBe(415);
  await bodyless.body?.cancel();
  expect(authenticated).toBe(0);
  expect(model.calls).toHaveLength(0);
  for (const contentType of ["application/json", "Application/JSON; charset=utf-8", "application/vnd.tessar+json"]) {
    const response = await post(contentType);
    expect(response.status, contentType).toBe(200);
    await response.body?.cancel();
  }
});
