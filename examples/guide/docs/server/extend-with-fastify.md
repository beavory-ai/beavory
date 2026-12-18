---
title: Extend the server with Fastify
description: Use any Fastify feature on the standalone host — routes with validation, plugins such as CORS and rate limits, hooks, decorators, parsers, error handlers and server options — and protect your own routes.
---

# Extend the server with Fastify

The standalone host is a [Fastify](https://fastify.dev) server, and Tessar hands it to you. `server.configure(app)` receives the Fastify instance, and `server.fastifyOptions` goes to the Fastify constructor. So anything Fastify offers works next to the Tessar routes: your own routes, any Fastify plugin, hooks, decorators, parsers and error handlers.

## Quickstart

`src/index.ts` adds a health check and a route that calls an Agent. Keep the runtime in a variable so your routes can reach it:

```ts
import { Tessar } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

const tessar = new Tessar({
  agents: [assistant],
  server: {
    fastifyOptions: { logger: true },
    configure(app) {
      app.get("/health", async () => ({ ok: true }));

      app.post<{ Body: { text: string } }>("/summaries", async (request) => {
        const result = await tessar.getAgent("assistant").generate(`Summarize: ${request.body.text}`);
        return { status: result.status, output: result.output };
      });
    },
  },
});

export default tessar;
```

Start it with the `src/server.ts` from [Standalone](standalone.md#quickstart), then call your route:

```sh
curl -X POST http://127.0.0.1:8080/summaries \
  -H "content-type: application/json" \
  -d '{"text":"Solid-state batteries replace the liquid electrolyte with a solid one."}'
```

- `configure` runs once, when `listen()` starts, so using `tessar` inside it is fine.
- `tessar.getAgent(id)`, `getController(id)` and `getGraph(id)` return what you registered.

## How `configure` fits in Fastify

`listen()` builds the server like this:

```text
Fastify root            ← fastifyOptions
└─ scope under prefix   ← configure(app) gets this scope
   ├─ your routes, hooks and plugins
   └─ Tessar scope      ← /api/... and the OpenAPI document
```

- **Hooks you add to `app` reach the Tessar routes too**, because the Tessar scope is a child of yours. They run before Tessar checks credentials.
- **Plugins follow Fastify's encapsulation.** A plugin wrapped with `fastify-plugin`, such as `@fastify/cors`, affects the whole scope. Any other plugin affects only the routes registered inside it.
- **Tessar keeps its own error handler and body parser** in its scope, so its routes keep their error format and accept only JSON.

## Add routes

Any Fastify route works, including its JSON Schema validation:

```ts
const MAX_TEXT_LENGTH = 10_000;

app.post<{ Body: { text: string } }>("/summaries", {
  schema: {
    body: {
      type: "object",
      required: ["text"],
      properties: { text: { type: "string", minLength: 1, maxLength: MAX_TEXT_LENGTH } },
    },
  },
}, async (request) => {
  const result = await tessar.getAgent("assistant").generate(`Summarize: ${request.body.text}`);
  return { status: result.status, output: result.output };
});
```

A body that fails the schema answers 400 before your handler runs.

- **Paths.** `configure` runs under `server.prefix`. With `prefix: "/v1"`, this route is `/v1/summaries`, next to `/v1/api/...`.
- **Avoid Tessar's paths.** A route that Tessar also registers under `/api`, or at `openapiPath` (default `/openapi.json`), makes `listen()` fail with a duplicate route error. Other paths under `/api` are yours.

## Add plugins

Register any Fastify plugin with `app.register()`. For example, a browser app on another origin needs CORS, and Tessar has no CORS option of its own. Install [`@fastify/cors`](https://github.com/fastify/fastify-cors) and register it:

```ts
import cors from "@fastify/cors";
import { Tessar } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

export default new Tessar({
  agents: [assistant],
  server: {
    async configure(app) {
      await app.register(cors, { origin: ["https://app.example.com"], credentials: true });
    },
  },
});
```

The same goes for [`@fastify/rate-limit`](https://github.com/fastify/fastify-rate-limit), [`@fastify/helmet`](https://github.com/fastify/fastify-helmet), [`@fastify/static`](https://github.com/fastify/fastify-static), [`@fastify/websocket`](https://github.com/fastify/fastify-websocket), [`@fastify/swagger`](https://github.com/fastify/fastify-swagger) and any other plugin. Whether a plugin also reaches the Tessar routes depends on the encapsulation rule above: CORS and rate limits use `fastify-plugin`, so they do. The Tessar routes already have their own OpenAPI document at `openapiPath`.

## Add hooks, decorators, parsers and handlers

```ts
import type { FastifyError } from "fastify";
import { Tessar } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

export default new Tessar({
  agents: [assistant],
  server: {
    configure(app) {
      // Runs for your routes and for the Tessar routes.
      app.addHook("onRequest", async (request, reply) => {
        reply.header("x-request-id", request.id);
      });

      app.decorate("serviceName", "assistant");
      app.get("/about", async () => ({ service: app.getDecorator<string>("serviceName") }));

      app.addContentTypeParser("text/plain", { parseAs: "string" }, (_request, body, done) => done(null, body));
      app.post<{ Body: string }>("/notes", async (request) => ({ length: request.body.length }));

      app.setErrorHandler(async (error: FastifyError, _request, reply) => {
        reply.code(error.statusCode ?? 500).send({ error: error.message });
      });
      app.setNotFoundHandler(async (request, reply) => {
        reply.code(404).send({ error: `No route for ${request.method} ${request.url}` });
      });
    },
  },
});
```

- **Hooks** on `app` run for every route under the prefix, Tessar's included. Use them for headers, logging and request IDs.
- **Content-type parsers** apply to your routes. The Tessar routes still accept only JSON.
- **`setErrorHandler`** handles errors from your routes. The Tessar routes answer their own errors in the [error envelope](../../reference/http-api.md#conventions).
- **`setNotFoundHandler`** answers unknown paths under the prefix, including unknown paths under `/api`. With a prefix, paths outside it get Fastify's default 404.

## Set server options

Options for the Fastify constructor go in `server.fastifyOptions`:

```ts
const BODY_LIMIT_BYTES = 1_048_576;

new Tessar({
  agents: [assistant],
  server: {
    fastifyOptions: {
      logger: { level: "info" },
      trustProxy: true,           // behind a load balancer
      bodyLimit: BODY_LIMIT_BYTES, // replaces Tessar's 16 MiB default
    },
  },
});
```

`fastifyOptions` also takes `https` or `http2` options to serve TLS directly, for example `https: { key, cert }`, and every other Fastify server option.

## Protect your routes

`server.auth` checks credentials on the Tessar routes only. Your routes and the OpenAPI document are public until you protect them, because health checks, webhooks and login callbacks usually need their own rules.

To reuse the same provider, call it from a hook in a plugin that holds only the routes to protect. Providers take a Fetch `Request`, so build one from the Fastify request:

```ts
import { JwtAuth } from "@tessar/auth-jwt";
import { Tessar } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

const auth = new JwtAuth({ secret: process.env.JWT_SECRET! });

export default new Tessar({
  agents: [assistant],
  server: {
    auth: { provider: auth },
    configure(app) {
      app.get("/health", async () => ({ ok: true })); // public

      app.register(async (privateRoutes) => {
        privateRoutes.addHook("onRequest", async (request, reply) => {
          const user = await auth.authenticate(new Request(`http://localhost${request.url}`, {
            headers: request.headers as Record<string, string>,
          }));
          if (!user) return reply.code(401).send({ error: "Unauthorized" });
        });
        privateRoutes.get("/me/usage", async () => ({ calls: 0 }));
      });
    },
  },
});
```

`/health` stays public; `/me/usage` needs the same bearer token as the Tessar routes.

## Limits

- **`configure` runs inside the prefix scope.** Things that belong to the Fastify root, such as constructor options, go in `fastifyOptions`. With a prefix, you cannot add routes outside it.
- **Tessar owns the server's lifecycle.** `listen()` calls Fastify's `listen()`, and `server.shutdown()` closes it. Use `onClose` hooks for your own cleanup.
- **Adapters ignore `configure` and `fastifyOptions`.** With the [Fastify](fastify.md), [Express](express.md) or [Hono](hono.md) adapter you own the app: add routes, plugins and hooks to it as usual. Hooks and middleware you add before `init()` also run for the Tessar routes.

## Next steps

| Goal | Start here |
| --- | --- |
| Require credentials on the Tessar routes | [Authentication](auth.md) |
| Add Tessar to an existing Fastify app | [Fastify adapter](fastify.md) |
| Learn routes, hooks, plugins and encapsulation | [Fastify documentation](https://fastify.dev/docs/latest/) |

See [`ServerOptions`](../../reference/server.md#constructor) in the Server API reference.
