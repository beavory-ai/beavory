import { startServer } from "./helpers.js";
import { afterEach, expect, test, vi } from "vitest";
import { Agent, Controller, defineTool } from "@beavory/core";
import { z } from "zod";
import { MockModel } from "@beavory/core/testing";
import { Beavory } from "../src/index.js";
import type { Hono, MiddlewareHandler } from "hono";
import Database from "libsql";
import { LibsqlStoragePlugin } from "@beavory/libsql";

const servers: { shutdown(): Promise<void> }[] = [];
afterEach(async () => { await Promise.all(servers.map(server => server.shutdown())); vi.restoreAllMocks(); });

export async function start(options: Partial<ConstructorParameters<typeof Beavory>[0]> = {}, configure?: (app: Hono) => void) {
  const beavory = new Beavory({
    agents: [new Agent({ id: crypto.randomUUID(), model: new MockModel([]) })], ...options,
    server: options.server
  });
  const server = await startServer(beavory, configure);
  servers.push(server);
  return { server, url: server.url };
}

test("auto boots and applies middleware in declaration order to built-in and custom routes", async () => {
  const order: string[] = [];
  const middleware = (name: string): MiddlewareHandler => async (_, next) => {
    order.push(name); await next(); order.push("after " + name);
  };
  const { url, server } = await start({}, app => {
    app.use("*", middleware("one"), middleware("two"));
    app.get("/health", c => c.json({ ok: true }));
  });
  expect(await (await fetch(url + "/health")).json()).toEqual({ ok: true });
  expect(order).toEqual(["one", "two", "after two", "after one"]);
  order.length = 0;
  expect((await fetch(url + "/api/agents")).status).toBe(200);
  expect(order).toEqual(["one", "two", "after two", "after one"]);
  await server.shutdown();
  await server.shutdown();
});

test("short circuit preserves developer response", async () => {
  const { url } = await start({}, app => { app.use("*", async c => c.text("private", 401)); });
  const response = await fetch(url + "/api/agents");
  expect(response.status).toBe(401);
  expect(await response.text()).toBe("private");
});

test("shutdown during initialization prevents listening and disposes supplied Controller", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const controller = new Controller({
    id: crypto.randomUUID(),
    agent: new Agent({ id: crypto.randomUUID(), model: new MockModel([]) }),
    plugins: [{ id: "gate", async setup() { await gate; } }],
  });
  const beavory = new Beavory({ controllers: [controller] });
  servers.push(beavory);
  const closed = beavory.shutdown();
  release();
  await closed;
  expect(controller.isReady()).toBe(false);
});

test("host shutdown leaves the developer database connection open", async () => {
  const database = new Database(":memory:");
  const close = vi.spyOn(database, "close");
  try {
    const controller = new Controller({
      id: crypto.randomUUID(), agent: new Agent({ id: crypto.randomUUID(), model: new MockModel([]) }),
      plugins: [new LibsqlStoragePlugin({ database })]
    });
    const { server } = await start({ agents: [], controllers: [controller] });
    await server.shutdown();
    expect(close).not.toHaveBeenCalled();
    expect(database.prepare("SELECT 1 AS value").get()).toMatchObject({ value: 1 });
  } finally { close.mockRestore(); database.close(); }
});

test("invalid adapter configuration during standalone startup disposes its runtime", async () => {
  let disposed = 0;
  const controller = new Controller({
    id: crypto.randomUUID(),
    agent: new Agent({ id: crypto.randomUUID(), model: new MockModel([]) }),
    plugins: [{ id: "owned", setup(context) { context.defer(() => { disposed++; }); } }],
  });
  const beavory = new Beavory({ controllers: [controller], server: { prefix: "/bad/" } });
  servers.push(beavory);
  await expect(startServer(beavory)).rejects.toMatchObject({ code: "InvalidConfiguration" });
  expect(controller.isReady()).toBe(false);
  expect(disposed).toBe(1);
});

test("a shutdown awaited in a hook of a cancel that an earlier shutdown already waits for does not hang", async () => {
  const ask = defineTool({
    name: "ask", description: "Ask", inputSchema: z.object({}), payloadSchema: z.json(), responseSchema: z.object({}),
    execute: (_input, context) => context.suspend({}), resume: () => "answered",
  });
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([{ toolCalls: [{ name: "ask", input: {} }] }]), tools: { ask } });
  let inside = false;
  const controller = new Controller({
    id: agent.id, agent, plugins: [{
      id: "stops", setup(context) {
        context.hook("stream.end", async () => { inside = true; await beavory.shutdown(); });
      },
    }],
  });
  const beavory = new Beavory({ controllers: [controller] });
  servers.push(beavory);
  await controller.initialize();
  const suspended = await agent.generate("question");
  expect(suspended.status).toBe("suspended");
  inside = false;
  const aborting = agent.abort(suspended.streamId, { reason: "stop" });
  await Promise.all([beavory.shutdown(), aborting]);
  expect(inside).toBe(true);
}, 5000);
