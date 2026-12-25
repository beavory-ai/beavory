---
title: Extend the server with Fastify
description: Use everything Fastify offers on the standalone host — routes with schemas, plugins such as CORS and rate limits, hooks, decorators, content-type parsers, error and not-found handlers and server options — and protect your own routes.
---

# Extend the server with Fastify

The standalone host is a [Fastify](https://fastify.dev) server, and Beavory hands it to you. `server.configure(app)` receives the real Fastify instance, scoped under your prefix, and `server.fastifyOptions` goes to the Fastify constructor. So anything Fastify offers works next to the Beavory routes: routes with JSON Schema validation, any Fastify plugin, hooks, decorators, content-type parsers, error and not-found handlers. Beavory adds no wrapper API of its own; you write Fastify code, and the [Fastify documentation](https://fastify.dev/docs/latest/) applies as written. This page shows how each feature fits next to the Beavory routes and where the two interact.

## Quickstart

`src/index.ts` adds a health check and a route that summarizes text with an Agent. Keep the runtime in a variable so your routes can reach it:

```ts
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

const HTTP_BAD_GATEWAY = 502;

const beavory = new Beavory({
  agents: [assistant],
  server: {
    fastifyOptions: { logger: true },
    configure(app) {
      app.get("/health", async () => ({ ok: true }));

      app.post<{ Body: { text: string } }>("/summaries", async (request, reply) => {
        const result = await beavory.getAgent("assistant").generate(`Summarize: ${request.body.text}`);
        if (result.status !== "completed") {
          request.log.error(result.error, `summary ${result.status}`); // provider failures arrive here; keep details out of the response
          return reply.code(HTTP_BAD_GATEWAY).send({ error: `The summary ${result.status}.` });
        }
        const answer = result.messages.at(-1);
        const summary = answer?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("") ?? "";
        return { status: result.status, summary };
      });
    },
  },
});

export default beavory;
```

Start it with the `src/server.ts` from [Standalone](standalone.md#quickstart), then call your routes:

```sh
curl http://127.0.0.1:8080/health
curl -X POST http://127.0.0.1:8080/summaries \
  -H "content-type: application/json" \
  -d '{"text":"Solid-state batteries replace the liquid electrolyte with a solid one."}'
```

The first call answers `{"ok":true}`. The second answers `{"status":"completed","summary":"…"}` with the model's summary, or a 502 with `{"error":"The summary failed."}` when the run does not complete. Both sit next to the Beavory routes: `GET /api/agents` still answers as before.

- **`configure` runs once**, when `listen()` starts and after the Controllers have initialized. Using `beavory` inside it is fine, because the variable is assigned long before `listen()` is called.
- **`beavory.getAgent(id)`** returns the registered Agent, the same instance the Beavory routes call, typed as that Agent, so `generate` takes its context. `listAgents()` returns them all, and `getController(id)` and `getGraph(id)` return the other registrations. A literal ID that is not registered is a compile error; an ID from the request (a `string`) compiles, and at runtime an unknown ID throws `AgentNotFound`, `ControllerNotFound` or `GraphNotFound`.
- **`logger: true`** turns on Fastify's request log for your routes and the Beavory routes alike.

## When to extend the standalone host

| You want | Put it in |
| --- | --- |
| Your own routes, plugins, hooks, decorators or handlers next to Beavory | `server.configure(app)` |
| Options of the Fastify server itself: logging, body limit, proxy trust, timeouts, TLS | `server.fastifyOptions` |
| Beavory inside a Fastify, Express or Hono app you already run | An [adapter](index.md#choose-a-host). `configure` and `fastifyOptions` are ignored there; extend your own app instead |

## How `configure` fits in Fastify

`listen()` builds the server like this:

```mermaid
%% The Fastify root holds the scope under your prefix, which holds your routes and the Beavory scope.
flowchart TD
  root["Fastify root, set by fastifyOptions"] --> scope["Scope under prefix, passed to configure(app)"]
  scope --> yours["Your routes, hooks and plugins"]
  scope --> beavory["Beavory scope: /api/... and the OpenAPI document"]
```

Fastify organizes a server as a tree of scopes; a plugin registered with `app.register()` creates a child scope. Three rules follow from the tree:

- **Hooks you add to `app` reach the Beavory routes too**, because the Beavory scope is a child of yours. They run before Beavory checks credentials.
- **Plugins follow Fastify's encapsulation.** Whatever a plugin adds stays inside the scope it creates, unless the plugin is wrapped with [`fastify-plugin`](https://github.com/fastify/fastify-plugin), which makes it add to the parent scope. Most official plugins, such as `@fastify/cors` and `@fastify/rate-limit`, use `fastify-plugin`, so they affect your routes and the Beavory routes. A plain plugin you write affects only the routes inside it.
- **Beavory keeps its own error handler and body parser** in its scope, so its routes keep their error format and their JSON handling whatever you set in yours.

`configure` runs before the Beavory routes are registered, so a hook you add with `app.addHook()` applies to them, and an `onRoute` hook sees each of them being added.

## Add routes

Any Fastify route works: `app.get()`, `app.post()`, `app.route()` with all its options, and route shorthands with a typed `Body`, `Querystring`, `Params` or `Headers`.

### Validate input and shape output

Give a route a JSON Schema, and Fastify validates the request before your handler runs:

```ts
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

const MAX_TEXT_LENGTH = 10_000;

const beavory = new Beavory({
  agents: [assistant],
  server: {
    configure(app) {
      app.post<{ Body: { text: string } }>("/summaries", {
        schema: {
          body: {
            type: "object",
            required: ["text"],
            properties: { text: { type: "string", minLength: 1, maxLength: MAX_TEXT_LENGTH } },
          },
          response: {
            200: {
              type: "object",
              properties: { status: { type: "string" }, threadId: { type: "string" } },
            },
          },
        },
      }, async (request) => beavory.getAgent("assistant").generate(`Summarize: ${request.body.text}`));
    },
  },
});

export default beavory;
```

- **A body that fails the schema** answers 400 before the handler runs, with Fastify's message, such as `body must have required property 'text'`. Your [error handler](#handle-errors-and-unknown-paths) receives it, so you can change its format.
- **The response schema filters the output.** The handler returns the whole `generate()` outcome, but the client receives only `status` and `threadId`, because Fastify serializes with the schema and drops other fields. Use it to keep internal data, such as the full message list, out of a public response.
- **Typed generics** such as `app.post<{ Body: { text: string } }>` type `request.body` for TypeScript only. The schema is what checks it at runtime.

Beavory's own routes validate their bodies in Beavory and are described by the [OpenAPI document](index.md#what-the-server-exposes). Your routes are not in that document; describe them with your own tooling, such as `@fastify/swagger`.

### Call Agents and graphs from your routes

A route of yours can do anything the SDK can, because it runs in the same process as the runtime. This webhook runs a [graph](../graph/index.md) to its end and stores the run in the same store the Beavory routes read:

```ts
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";
import { report } from "./graph.js";
import { store } from "./graph-store.js";

const beavory = new Beavory({
  agents: [assistant],
  graphs: [{ graph: report, store }],
  server: {
    configure(app) {
      app.post<{ Body: { topic: string } }>("/webhooks/report", async (request) => {
        const { runId, status } = await report.run({ topic: request.body.topic }, { store });
        return { runId, status };
      });
    },
  },
});

export default beavory;
```

The answer is `{"runId":"…","status":"completed"}`, `suspended` when the graph waits for a person, or `failed` when a node throws. A client then reads the run through `GET /api/graphs/report/runs/:runId` and resumes it through `POST /api/graphs/report/run` with `{ resume }`, like any other. One difference remains: `beavory.shutdown()` cancels and stores the graph runs that the Beavory routes started, but it does not know the runs your routes start. A run of yours still going at shutdown can fail when its Agents are disposed, so keep such routes short, or start long runs through `POST /api/graphs/:graphId/stream` instead.

Keep Session work on the Beavory routes. The server holds one handle for each open Session, and `controller.getSession()` in your route would open a second handle to the same Session; two handles writing one conversation conflict. A route that must act on a conversation can call the HTTP API, or let the client do it.

### Choose paths

- **Your routes live under the prefix.** `configure` runs inside `server.prefix`, so with `prefix: "/v1"` the route above is `/v1/summaries`, next to `/v1/api/...`. You cannot add routes outside the prefix from `configure`.
- **Avoid Beavory's paths.** A route that Beavory also registers, such as `GET /api/agents`, or one at `openapiPath`, makes `listen()` reject with Fastify's `FST_ERR_DUPLICATED_ROUTE`.
- **Other paths under `/api` are yours**, for example `GET /api/usage`. Beavory does not check credentials on them and they are not in the OpenAPI document; to clients they look like Beavory routes, so prefer a path of your own, such as `/app/...`, unless you want that.

## Add plugins

Register any Fastify plugin with `app.register()`, and `await` it when a later line depends on it. Make `configure` `async` for that.

### Allow browsers on other origins (CORS)

A browser app on another origin, such as `https://app.example.com` calling `https://api.example.com`, needs CORS, and Beavory has no CORS option of its own. Install [`@fastify/cors`](https://github.com/fastify/fastify-cors) and register it:

```ts
import cors from "@fastify/cors";
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

const ALLOWED_ORIGINS = ["https://app.example.com"];

export default new Beavory({
  agents: [assistant],
  server: {
    async configure(app) {
      await app.register(cors, {
        origin: ALLOWED_ORIGINS,
        credentials: true,
        allowedHeaders: ["authorization", "content-type"],
      });
    },
  },
});
```

- **It reaches the Beavory routes**, because `@fastify/cors` uses `fastify-plugin`. It also answers the browser's preflight `OPTIONS` requests, which Beavory has no routes for.
- **Preflight happens on every write.** Beavory write routes (`POST`, `PUT`, `PATCH`) accept only `content-type: application/json` (or another `application/*+json` type) and answer 415 `UnsupportedMediaType` to anything else, even when the route ignores its body. A browser sends a JSON content type cross-origin only after a preflight, so a form post or a no-CORS `fetch` from another site never reaches a Beavory route, cookies or not. The client sends that header on every write, and often an `authorization` header too. Allow both headers, as above.
- **`credentials: true`** is needed when the browser sends cookies (`credentials: "include"` in [`@beavory/client`](../client/index.md#allow-browser-origins-cors)). A credentialed request needs a specific origin; `*` is refused by browsers.
- **SSE needs nothing extra.** `@beavory/client` reads streams with `fetch`, so the same CORS rules apply to them.

### Limit request rates

[`@fastify/rate-limit`](https://github.com/fastify/fastify-rate-limit) limits how many requests a client may send in a time window:

```ts
import rateLimit from "@fastify/rate-limit";
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

const MAX_REQUESTS_PER_WINDOW = 60;
const RATE_WINDOW = "1 minute";

export default new Beavory({
  agents: [assistant],
  server: {
    fastifyOptions: { trustProxy: true },
    async configure(app) {
      await app.register(rateLimit, {
        max: MAX_REQUESTS_PER_WINDOW,
        timeWindow: RATE_WINDOW,
        keyGenerator: (request) => request.headers.authorization ?? request.ip,
      });
    },
  },
});
```

- **It counts requests to the Beavory routes too.** A client over the limit gets 429 from the plugin before Beavory runs, so the model is never called.
- **A stream counts once**, when it opens, however long it stays open.
- **Choose the key.** The default key is the client's IP address, which behind a proxy is the proxy's unless you set `trustProxy`. Keying by the `authorization` header, as above, limits each token separately; the plugin runs before Beavory checks the token, so an invalid token still counts.
- **Model cost is a different limit.** The plugin counts requests, not tokens. Limit what one run may do with the Agent's [limits](../agents/index.md#limits).

### Other plugins

Register the others the same way: [`@fastify/helmet`](https://github.com/fastify/fastify-helmet) for security headers, [`@fastify/static`](https://github.com/fastify/fastify-static) to serve a web app's files next to the API, [`@fastify/compress`](https://github.com/fastify/fastify-compress) for compression, [`@fastify/swagger`](https://github.com/fastify/fastify-swagger) to document your routes, [`@fastify/websocket`](https://github.com/fastify/fastify-websocket) for WebSocket routes of your own. Whether one reaches the Beavory routes depends on `fastify-plugin`, as above; read the plugin's README. A compression plugin that buffers whole responses would hold back SSE events: check that it streams `text/event-stream`, or limit it to your routes.

### Write your own plugin

A plugin is an `async` function that receives a scope. Without `fastify-plugin`, what it adds stays inside it, which is how you apply something to a group of routes only:

```ts
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

export default new Beavory({
  agents: [assistant],
  server: {
    async configure(app) {
      await app.register(async (admin) => {
        admin.addHook("onRequest", async (request, reply) => {
          if (request.headers["x-admin-key"] !== process.env.ADMIN_KEY) return reply.code(403).send({ error: "Forbidden" });
        });
        admin.get("/stats", async () => ({ uptime: process.uptime() }));
      }, { prefix: "/admin" });
    },
  },
});
```

The hook runs for `/admin/stats` only. The Beavory routes and your other routes are not affected, because the hook lives in the child scope.

## Add hooks

Hooks run code at a point in each request's lifecycle. A hook added to `app` in `configure` runs for every route under the prefix: your routes and the Beavory routes.

```ts
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

export default new Beavory({
  agents: [assistant],
  server: {
    configure(app) {
      app.addHook("onRequest", async (request, reply) => {
        reply.header("x-request-id", request.id);
      });
      app.addHook("onResponse", async (request, reply) => {
        request.log.info({ url: request.url, status: reply.statusCode, ms: reply.elapsedTime }, "request done");
      });
    },
  },
});
```

The request hooks run in this order. Beavory checks credentials and calls the runtime inside its route handler, so every hook up to `preHandler` runs before the credentials are checked:

| Hook | Runs | Typical use |
| --- | --- | --- |
| `onRequest` | First, before the body is read | Request IDs, headers, blocking a request early |
| `preParsing` | Before the body is parsed | Transforming the raw body stream |
| `preValidation` | After parsing, before schema validation | Normalizing input |
| `preHandler` | Before the handler | Checks that need the parsed body |
| `preSerialization` | Before a JSON payload is serialized | Changing your route's output |
| `onSend` | Before the response is sent | Headers based on the payload |
| `onResponse` | After the response is sent; for SSE, when the stream ends | Logging and metrics |
| `onError` | When the route throws, before the error handler answers | Reporting errors |
| `onTimeout`, `onRequestAbort` | On a socket timeout or a client disconnect | Cleanup |

Two things to know about hooks on Beavory routes:

- **Reject with `reply`, not by throwing.** A hook that answers with `reply.code(401).send(...)` ends the request with your answer. A hook that throws is handled by Beavory's error handler, because the route belongs to Beavory's scope: the client gets your error's 4xx status, but the message is replaced with `Runtime request failed`.
- **Hooks see requests that will fail authentication.** An `onRequest` hook runs before Beavory returns 401, so do not trust the caller's identity there. To know the user, authenticate in your hook yourself, as in [Protect your routes](#protect-your-routes).

Application hooks run at points in the server's life, not per request:

- **`onRoute`** runs as each route is added, including each Beavory route. Use it to list or log the routes.
- **`onReady`** runs once, before the server starts listening.
- **`onClose`** runs when `server.shutdown()` closes the server. Close what your routes opened there, such as a cache connection. The runtime shuts down at the same time, so do not start new Agent work from it.

## Add decorators

Decorators attach values to the Fastify instance, to each request or to each reply. Combined with a hook, a request decorator carries data from the hook to your handlers:

```ts
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

declare module "fastify" {
  interface FastifyRequest {
    tenant: string;
  }
}

const DEFAULT_TENANT = "public";

export default new Beavory({
  agents: [assistant],
  server: {
    configure(app) {
      app.decorate("serviceName", "assistant");
      app.decorateRequest("tenant", DEFAULT_TENANT);

      app.addHook("onRequest", async (request) => {
        const header = request.headers["x-tenant"];
        if (typeof header === "string") request.tenant = header;
      });

      app.get("/about", async (request) => ({
        service: app.getDecorator<string>("serviceName"),
        tenant: request.tenant,
      }));
    },
  },
});
```

- `decorate` adds a value to the instance, `decorateRequest` and `decorateReply` add a field to every request or reply. Declare request and reply fields with `declare module "fastify"`, as above, so TypeScript knows them. The declaration, like the `fastify` type imports on this page, needs `fastify` in your own dependencies, at the version `@beavory/server` depends on so that both resolve to one copy: with a strict package manager such as pnpm, `@beavory/server`'s copy is hidden from your code, TypeScript reports `Invalid module name in augmentation` and `request.tenant` does not exist.
- A request decorator is set for Beavory routes too, because the hook runs for them. Beavory does not read your decorators; use them in your own hooks and routes.
- Decorators follow encapsulation like everything else: one added inside a plain plugin exists only in that plugin's scope.

## Parse other content types

Fastify parses JSON and plain text by default. Add a parser for other types, for example a form post from an HTML page:

```ts
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

export default new Beavory({
  agents: [assistant],
  server: {
    configure(app) {
      app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(body as string)));
      });
      app.post<{ Body: { email?: string } }>("/signup", async (request) => ({ email: request.body.email ?? null }));
    },
  },
});
```

Your parsers apply to your routes only. The Beavory scope replaces all parsers with its own JSON parser and checks the `content-type` of every write before it parses the body or authenticates: anything other than `application/json` or `application/*+json`, including a write with no `content-type`, answers 415 `UnsupportedMediaType`. A form post to a Beavory route therefore never runs it.

## Handle errors and unknown paths

`setErrorHandler` and `setNotFoundHandler` set how your routes answer errors and how unknown paths answer:

```ts
import type { FastifyError } from "fastify";
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

const INTERNAL_SERVER_ERROR = 500;
const NOT_FOUND = 404;

export default new Beavory({
  agents: [assistant],
  server: {
    configure(app) {
      app.setErrorHandler(async (error: FastifyError, request, reply) => {
        const status = error.statusCode ?? INTERNAL_SERVER_ERROR;
        if (status >= INTERNAL_SERVER_ERROR) request.log.error(error);
        return reply.code(status).send({ error: status >= INTERNAL_SERVER_ERROR ? "Internal error" : error.message });
      });

      app.setNotFoundHandler(async (request, reply) => {
        return reply.code(NOT_FOUND).send({ error: `No route for ${request.method} ${request.url}` });
      });
    },
  },
});
```

- **`setErrorHandler`** handles errors from your routes, including schema validation failures and errors your hooks throw on your routes. Without it, Fastify answers with its default format and the error's message.
- **The Beavory routes keep their own handler.** They always answer in the [error envelope](index.md#errors), and hide the message of 5xx errors.
- **`setNotFoundHandler`** answers every unknown path under the prefix, including unknown paths under `/api`, such as `/api/nope`. Without it, those get Fastify's default 404 body, `{"message":"Route GET:/api/nope not found","error":"Not Found","statusCode":404}`, not Beavory's envelope. A known Beavory route with an unknown ID, such as `/api/agents/missing`, is answered by Beavory: 404 `NotFound` in the envelope.
- **With a prefix**, paths outside it get Fastify's default 404, because your handler lives inside the prefix scope.

## Set server options

Options for the Fastify constructor go in `server.fastifyOptions`:

```ts
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

const BODY_LIMIT_BYTES = 4 * 1024 * 1024;
const KEEP_ALIVE_TIMEOUT_MS = 65_000;

export default new Beavory({
  agents: [assistant],
  server: {
    fastifyOptions: {
      logger: { level: "info" },
      trustProxy: true,
      bodyLimit: BODY_LIMIT_BYTES,
      keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
      genReqId: (request: IncomingMessage) => (request.headers["x-request-id"] as string | undefined) ?? randomUUID(),
    },
  },
});
```

- **`logger`** takes `true` or [pino](https://getpino.io) options. Your handlers log through `request.log`, with the request ID attached.
- **`trustProxy`** makes Fastify read the `X-Forwarded-*` headers of a proxy in front, for `request.ip`, `request.protocol` and `request.host`, and for the URL that `server.auth` providers see. Set it only behind a proxy you control.
- **`bodyLimit`** sets one limit for your routes and the Beavory routes. Without it, the Beavory routes accept 16 MiB and your routes Fastify's default of 1 MiB.
- **`keepAliveTimeout`, `connectionTimeout` and `requestTimeout`** set the Node server's timeouts. A keep-alive timeout above your load balancer's idle timeout avoids reset connections. `requestTimeout` limits how long a client may take to send a request, not how long a stream stays open.
- **`genReqId`** sets `request.id`, for example from an incoming `x-request-id` header so the ID follows the request across services.
- **`https` or `http2`** options serve TLS or HTTP/2 from Node directly, for example `https: { key, cert }`.

Every [Fastify server option](https://fastify.dev/docs/latest/Reference/Server/) is accepted. The Beavory routes need nothing from them, so change them freely.

## Protect your routes

`server.auth` checks credentials on the Beavory routes only. Your routes and the OpenAPI document are public until you protect them. That is deliberate: health checks, webhooks and login callbacks usually need their own rules.

To protect a group of routes with the same provider, call it from a hook in a plugin that holds only those routes. Providers take a Fetch `Request`, so build one from the Fastify request:

```ts
import type { FastifyRequest } from "fastify";
import { JwtAuth, type JwtUser } from "@beavory/auth-jwt";
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

declare module "fastify" {
  interface FastifyRequest {
    user: JwtUser | null;
  }
}

const UNAUTHORIZED = 401;
const auth = new JwtAuth({ secret: process.env.JWT_SECRET! });

function toFetchRequest(request: FastifyRequest): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  return new Request(`${request.protocol}://${request.host}${request.url}`, { method: request.method, headers });
}

const beavory = new Beavory({
  agents: [assistant],
  server: {
    auth: { provider: auth, scope: (user) => ({ userId: user.sub }) },
    async configure(app) {
      app.get("/health", async () => ({ ok: true })); // public

      await app.register(async (privateRoutes) => {
        privateRoutes.decorateRequest("user", null);
        privateRoutes.addHook("onRequest", async (request, reply) => {
          request.user = await auth.authenticate(toFetchRequest(request));
          if (!request.user) return reply.code(UNAUTHORIZED).send({ error: "Unauthorized" });
        });

        privateRoutes.post<{ Body: { text: string } }>("/summaries", async (request) => {
          const scope = { userId: request.user!.sub };
          const result = await beavory.getAgent("assistant").generate(`Summarize: ${request.body.text}`, { scope });
          return { status: result.status, threadId: result.threadId };
        });
      });
    },
  },
});

export default beavory;
```

- `/health` stays public. `/summaries` needs the same bearer token as the Beavory routes, and the hook does not reach the Beavory routes, which `server.auth` already covers.
- **Pass the user's scope on.** The route runs the Agent with the same `scope` that `server.auth` gives Beavory routes, so the Thread it creates belongs to that user like one created over HTTP.
- **A provider that throws**, for example because a key endpoint is unreachable, makes your hook throw; your error handler answers it. `server.auth` answers the same case with 500 on Beavory routes.
- To protect the OpenAPI document, block it in an `onRequest` hook on `app` that checks `request.url`, or serve it under a path only your network reaches.

## Limits

- **`configure` runs inside the prefix scope.** Things that belong to the Fastify root, such as constructor options, go in `fastifyOptions`. With a prefix, you cannot add routes outside it.
- **Beavory owns the server's lifecycle.** `listen()` calls Fastify's `listen()`, and `server.shutdown()` closes it. Do not call `app.listen()` or `app.close()` yourself; use `onClose` hooks for your own cleanup.
- **Beavory's scope is closed to you.** You cannot change the error handler, parsers or body limit of the Beavory routes from `configure`, other than through `fastifyOptions.bodyLimit`. Change what they answer with hooks on `app`.
- **Adapters ignore `configure` and `fastifyOptions`.** With the [Fastify](fastify.md), [Express](express.md) or [Hono](hono.md) adapter you own the app: add routes, plugins and hooks to it as usual. Hooks and middleware you add before `init()` also run for the Beavory routes.

## Related

| Goal | Start here |
| --- | --- |
| Require credentials on the Beavory routes | [Authentication](auth.md) |
| Port, address, prefix and shutdown | [Standalone](standalone.md) |
| Add Beavory to an existing Fastify app | [Fastify adapter](fastify.md) |
| Learn routes, hooks, plugins and encapsulation | [Fastify documentation](https://fastify.dev/docs/latest/) |

See [`ServerOptions`](../../reference/server.md#constructor) in the Server API reference.
