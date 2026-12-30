import { get } from "node:http";
import { afterEach, expect, test, vi, expectTypeOf } from "vitest";
import fastify from "fastify";
import { Agent, Controller } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { Beavory } from "../src/index.js";
import type { AuthProvider } from "../src/index.js";
import { BeavoryServer as FastifyServer } from "../src/framework/fastify.js";
import { start, startServer } from "./helpers.js";
import { snapshotAuth } from "../src/http/access.js";

type User = { id: string; role: string };
const provider: AuthProvider<User> = {
  async authenticate(request) {
    const id = request.headers.get("x-user");
    return id ? { id, role: id === "admin" ? "admin" : "reader" } : null;
  }
};
let host: Awaited<ReturnType<typeof start>> | undefined;
afterEach(async () => { await host?.server.shutdown(); host = undefined; });

test("class authorization policy methods keep their receiver in the snapshot", () => {
  class Policy {
    readonly provider = provider;
    #role = "reader";
    authorize() { return this.#role === "reader"; }
    scope(user: User) { return { id: user.id, role: this.#role }; }
  }
  const user = { id: "alice", role: "reader" };
  const auth = snapshotAuth(new Policy())!;
  expect(auth.provider).toBe(provider);
  expect(auth.authorize?.({ user, request: new Request("http://test") })).toBe(true);
  expect(auth.scope?.(user)).toEqual({ id: "alice", role: "reader" });
});

test("auth is optional and custom routes/middleware remain developer-owned", async () => {
  host = await start({ server: { auth: { provider } } }, beavory => startServer(beavory, app => {
    app.post("/auth/login", c => c.json({ token: "issued-by-dev" }));
  }));
  expect((await host.request("/api/agents")).status).toBe(401);
  expect((await host.request("/auth/login", "POST", {})).status).toBe(200);
  expect((await host.request("/openapi.json")).status).toBe(200);
  expect((await fetch(host.url + "/api/agents", { headers: { "x-user": "alice" } })).status).toBe(200);
  expect((await fetch(host.url + "/api/agents", { method: "HEAD" })).status).toBe(401);
});

test("authorization sees the inferred identity and request before runtime/SSE work", async () => {
  const model = new MockModel([{ text: "answer" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  host = await start({
    agents: [agent], server: {
      auth: {
        provider, authorize: ({ user, request }) => {
          expectTypeOf(user).toEqualTypeOf<User>();
          return user.role === "admin" || request.method === "GET";
        }
      }
    }
  });
  const path = `/api/agents/${agent.id}/stream`;
  const response = await fetch(host.url + path, { method: "POST", headers: { "x-user": "alice", "content-type": "application/json" }, body: JSON.stringify({ input: "deny" }) });
  expect(response.status).toBe(403);
  expect(model.calls).toHaveLength(0);
  const allowed = await fetch(host.url + path, { method: "POST", headers: { "x-user": "admin", "content-type": "application/json" }, body: JSON.stringify({ input: "allow" }) });
  expect(allowed.status).toBe(200);
  expect(await allowed.text()).toContain('"status":"completed"');
});

test("middleware runs before auth; failed providers and invalid policy results fail closed", async () => {
  const authenticate = vi.fn().mockRejectedValue(new Error("identity unavailable"));
  host = await start({ server: { auth: { provider: { authenticate } } } }, beavory => startServer(beavory, app => {
    app.use("*", async (c, next) => {
      if (c.req.header("x-block")) return c.text("blocked", 403);
      await next();
    });
  }));
  expect((await fetch(host.url + "/api/agents", { headers: { "x-block": "yes" } })).status).toBe(403);
  expect(authenticate).not.toHaveBeenCalled();
  expect((await fetch(host.url + "/api/agents")).status).toBe(500);
});

test("invalid auth config is rejected without initializing controllers", async () => {
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([]) });
  const controller = new Controller({ id: crypto.randomUUID(), agent });
  try {
    expect(() => new Beavory({ controllers: [controller], server: { auth: {} as never } })).toThrow();
    expect(controller.isReady()).toBe(false);
  } finally { await controller.dispose(); }
});

test("unmatched requests do not restore sessions before authentication", async () => {
  const controller = new Controller({ id: "protected", agent: new Agent({ id: "protected-agent", model: new MockModel([]) }) });
  const restore = vi.spyOn(controller, "getSession");
  host = await start({ controllers: [controller], server: { auth: { provider } } });
  for (const [method, path] of [["OPTIONS", "/state"], ["GET", "/unknown"]]) {
    expect((await fetch(host.url + "/api/agents/protected-agent/sessions/missing" + path, { method })).status).toBe(404);
  }
  expect(restore).not.toHaveBeenCalled();
  expect((await fetch(host.url + "/api/agents/protected-agent/sessions/missing/state")).status).toBe(401);
  expect(restore).not.toHaveBeenCalled();
});

test("invalid identity, authorization and scope callback values never allow access", async () => {
  for (const policy of [
    { provider: { authenticate: async () => undefined } },
    { provider, authorize: () => "yes" },
    { provider, scope: () => ({ userId: undefined }) },
  ]) {
    host = await start({ server: { auth: policy as never } });
    expect((await fetch(host.url + "/api/agents", { headers: { "x-user": "alice" } })).status).toBe(500);
    await host.server.shutdown(); host = undefined;
  }
});

test("provider request-body inspection does not consume the runtime input", async () => {
  const model = new MockModel([{ text: "answer" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  host = await start({
    agents: [agent], server: {
      auth: {
        provider: {
          authenticate: async request => {
            expect(await request.json()).toEqual({ input: "hello" });
            return { id: "alice" };
          }
        }
      }
    }
  });
  expect((await host.request(`/api/agents/${agent.id}/generate`, "POST", { input: "hello" })).status).toBe(200);
  expect(model.calls).toHaveLength(1);
});

test("authorize sees one spelling of a path, however the caller wrote it", async () => {
  const seen: string[] = [], bodies: string[] = [];
  const agents = ["reviewer", "a b/c"].map(id => new Agent({ id, model: new MockModel([]) }));
  const beavory = () => new Beavory({
    agents,
    server: {
      auth: {
        provider: { authenticate: () => ({ id: "u" }) },
        authorize: async ({ request }) => {
          const { pathname, search } = new URL(request.url);
          seen.push(pathname + search);
          if (request.method === "POST") bodies.push(await request.text());
          return !pathname.startsWith("/api/agents/reviewer");
        },
      },
    },
  });
  const web = await startServer(beavory());
  const app = fastify({ routerOptions: { caseSensitive: false, ignoreDuplicateSlashes: true, ignoreTrailingSlash: true } });
  await new FastifyServer({ app, beavory: beavory(), prefix: "/beavory" }).init();
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    for (const [url, paths] of [
      [web.url, ["/api/agents/reviewer", "/api/agents/r%65viewer", "/api/agents/%72eviewer/tools"]],
      [base + "/beavory", ["/api/agents/r%65viewer", "/api/%61gents/reviewer", "/API/Agents/reviewer", "/api//agents/reviewer", "/api/agents/reviewer/"]],
    ] as const) for (const path of paths) expect((await fetch(url + path)).status, path).toBe(403);
    const body = JSON.stringify({ input: "Hi" });
    expect((await fetch(web.url + "/api/agents/r%65viewer/generate", { method: "POST", headers: { "content-type": "application/json" }, body })).status).toBe(403);
    expect(bodies).toEqual([body]);
    seen.length = 0;
    expect((await fetch(web.url + "/api/agents/%61%20b%2fc?x=1")).status).toBeGreaterThanOrEqual(200);
    expect(seen).toEqual(["/api/agents/a%20b%2Fc?x=1"]);
    // Fastify matches these, and no URL can name such an id, so the policy is not asked about another path.
    seen.length = 0;
    const { port } = new URL(base);
    for (const path of ["/api/agents/..", "/api/agents/%2e%2e", "/api/agents/./tools"]) {
      const status = await new Promise((resolve, reject) => { get({ host: "127.0.0.1", port, path: "/beavory" + path }, (answer) => { answer.resume(); resolve(answer.statusCode); }).on("error", reject); });
      expect(status, path).toBe(400);
    }
    expect(seen).toEqual([]);
  } finally {
    await app.close();
    await web.shutdown();
  }
});
