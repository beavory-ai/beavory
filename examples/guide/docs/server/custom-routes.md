---
title: Custom routes and Fastify
description: Add your own routes, Fastify plugins, hooks and options next to the Tessar routes, call your agents from them, and protect them.
---

# Custom routes and Fastify

Goal: serve your own endpoints, such as a health check, a webhook or a login callback, beside the Tessar routes, and configure the HTTP server with Fastify plugins and options.

Tessar serves only its runtime routes ([HTTP API](../../reference/http-api.md)). Everything else is yours. Where you add it depends on how you host:

| Host | Where your routes, plugins and hooks go |
| --- | --- |
| [Standalone](standalone.md) (`tessar.listen()`) | `server.configure(app)`, which receives Tessar's own Fastify instance |
| [Fastify](fastify.md), [Express](express.md), [Hono](hono.md) adapters | Your own app, as usual. Tessar only mounts its routes under its prefix |

## 1. Add routes to the standalone host

`server.configure(app)` runs once, when `listen()` starts, before the Tessar routes are registered. `app` is a [Fastify](https://fastify.dev) instance, so any Fastify route works. To call your agents from a route, keep the runtime in a variable:

```ts
// src/index.ts
import { Tessar } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

const tessar = new Tessar({
  agents: [assistant],
  server: {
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

- **Paths.** `configure` runs inside `server.prefix`. With `prefix: "/v1"`, the routes above are `/v1/health` and `/v1/summaries`, next to `/v1/api/...`.
- **Avoid Tessar's paths.** Don't register a route that Tessar also registers under `/api` or at `openapiPath` (default `/openapi.json`): Fastify fails at startup with a duplicate route error.
- **The runtime.** `tessar.getAgent(id)`, `tessar.getController(id)` and `tessar.getGraph(id)` return what you registered; see the [server reference](../../reference/server.md#methods). Referencing `tessar` inside `configure` is fine, because `configure` runs later, when `listen()` is called.

## 2. Configure Fastify

Options for the Fastify constructor go in `server.fastifyOptions`:

```ts
const tessar = new Tessar({
  agents: [assistant],
  server: {
    fastifyOptions: {
      logger: true,         // Fastify's request logger
      trustProxy: true,     // behind a load balancer
      bodyLimit: 1_048_576, // bytes; Tessar's default is 16 MiB
    },
  },
});
```

`fastifyOptions` also accepts `https` or `http2` options to serve TLS directly.

Plugins, hooks, error handlers and decorators go in `configure`, with Fastify's usual API. For example, browsers calling the server from another origin need CORS, and Tessar has no CORS option. Install [`@fastify/cors`](https://github.com/fastify/fastify-cors) and register it:

```ts
import cors from "@fastify/cors";
import type { FastifyError } from "fastify";

const tessar = new Tessar({
  agents: [assistant],
  server: {
    async configure(app) {
      await app.register(cors, { origin: ["https://app.example.com"], credentials: true });
      app.addHook("onRequest", async (_request, reply) => {
        reply.header("x-service", "assistant");
      });
      app.setErrorHandler(async (error: FastifyError, _request, reply) => {
        reply.code(error.statusCode ?? 500).send({ error: error.message });
      });
    },
  },
});
```

Rate limiting ([`@fastify/rate-limit`](https://github.com/fastify/fastify-rate-limit)) and security headers ([`@fastify/helmet`](https://github.com/fastify/fastify-helmet)) are registered the same way.

Which routes a plugin or hook reaches follows Fastify's encapsulation:

- **Hooks added directly to `app`** run for your routes and for the Tessar routes, because both live under that scope. Use this for headers, logging and request IDs.
- **Plugins registered with `app.register()`** are encapsulated, unless the plugin opts out with `fastify-plugin` as `@fastify/cors` and `@fastify/rate-limit` do. An encapsulated plugin affects only the routes registered inside it.
- **`setErrorHandler`** handles errors thrown by your routes. Tessar's routes answer their own errors in the [error envelope](../../reference/http-api.md#conventions).

## 3. Protect your routes

`server.auth` checks credentials only on the Tessar routes. Your routes and the OpenAPI document are public until you protect them. That is deliberate: health checks, webhooks and login callbacks usually need their own rules.

To reuse the same provider, call it from a hook in an encapsulated scope that holds only the routes to protect. Providers take a Fetch `Request`, so build one from the Fastify request:

```ts
import { JwtAuth } from "@tessar/auth-jwt";

const auth = new JwtAuth({ secret: process.env.JWT_SECRET! });

const tessar = new Tessar({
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

## 4. Add routes in an existing app

With an adapter, you own the app: add routes, plugins and hooks to it as you always would. `server.configure` and `server.fastifyOptions` are not used by adapters. Tessar registers its routes under the adapter's `prefix`:

```ts
import Fastify from "fastify";
import cors from "@fastify/cors";
import { TessarServer } from "@tessar/server/fastify";
import tessar from "./index.js";

const app = Fastify({ logger: true });
await app.register(cors, { origin: ["https://app.example.com"] });
app.get("/health", async () => ({ ok: true }));

const server = new TessarServer({ app, tessar, prefix: "/tessar" });
await server.init();
await app.listen({ port: 3000 });
```

Your hooks and plugins registered on `app` before `init()` also run for the Tessar routes, which sit in a child scope of `app`. The same idea applies to [Express](express.md) middleware and [Hono](hono.md) middleware: anything mounted before Tessar runs first.

## Next steps

- [Authentication](auth.md) covers `server.auth` and the provider packages.
- The [server reference](../../reference/server.md) lists every `Tessar` option and method.
- [Fastify's documentation](https://fastify.dev/docs/latest/) covers routes, hooks, plugins and encapsulation.
