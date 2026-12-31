---
title: Fastify
description: Register Beavory's HTTP and SSE routes as a plugin in an existing Fastify app with @beavory/server/fastify — how it mounts, hooks and encapsulation, body limits, errors, CORS and shutdown.
---

# Fastify

`@beavory/server/fastify` registers the Beavory routes as a plugin in a Fastify app you already run. Your app keeps its port, hooks, plugins, error handling and lifecycle; Beavory adds one plugin with a native Fastify route for each Beavory route, under a prefix you choose. If Beavory is the whole service, the [standalone host](standalone.md) builds the Fastify app for you instead.

## Quickstart

Start from the runtime in `src/index.ts`, as in [Serve agents over HTTP](index.md#quickstart), and install Fastify:

```npm
npm install @beavory/server fastify
```

`src/app.ts`:

```ts
import Fastify from "fastify";
import { BeavoryServer } from "@beavory/server/fastify";
import beavory from "./index.js";

const PORT = 3000;

const app = Fastify({ logger: true });
// Your own hooks, plugins and routes go here.
app.get("/health", async () => ({ ok: true }));

const server = new BeavoryServer({ app, beavory, prefix: "/beavory" });
await server.init();
await app.listen({ port: PORT });

process.once("SIGTERM", async () => {
  await app.close(); // also shuts down the adapter and ends Beavory SSE
  await beavory.shutdown();
});
```

Build and run it, then list the Agents:

```sh
npm run build && node --env-file=.env dist/app.js
curl http://localhost:3000/beavory/api/agents
curl http://localhost:3000/health
```

The first `curl` answers the Agent list, the second `{"ok":true}`. The Agents are at `/beavory/api/agents` and the OpenAPI document at `/beavory/openapi.json`.

- **`new BeavoryServer()`** checks the options and nothing else.
- **`init()`** waits for the runtime's Controllers to initialize, then registers the Beavory plugin under `prefix`. Call it before `app.listen()` or `app.ready()`.
- **`app.close()`** ends Beavory's SSE streams through a `preClose` hook the adapter adds, then closes your server. `beavory.shutdown()` disposes the runtime afterwards; the adapter never does that for you, because one runtime can be served by several adapters.

## How it fits in your app

The adapter registers a child plugin of the instance you pass:

```mermaid
%% Your app holds your own routes and the Beavory scope under the prefix.
flowchart TD
  app["Your app: hooks, plugins and error handler"] --> yours["Your routes"]
  app --> beavory["Beavory scope under prefix: /api/... and the OpenAPI document"]
```

- **Your hooks reach the Beavory routes.** Hooks on `app`, and plugins wrapped with `fastify-plugin`, such as `@fastify/cors` or `@fastify/rate-limit`, apply to the Beavory routes as to any child. Register them before `init()`, as you would for any plugin.
- **The routes are native Fastify routes.** `onRoute` hooks see them, Fastify's logger logs them and `app.printRoutes()` lists them.
- **Authentication runs inside Beavory's handlers.** [`server.auth`](auth.md) from the `Beavory` options checks the Beavory routes after all your hooks, so a hook that rejects a request answers before Beavory sees it.
- **`server.configure` and `server.fastifyOptions` are ignored**, because you own the app. Pass Fastify options to your own `Fastify()` call and add routes to your own app.

`prefix` and `openapiPath` default to `server.prefix` and `server.openapiPath` from the `Beavory` options; the adapter's options override them.

## Mount Beavory in a scope of its own

`app` can also be an encapsulated scope instead of the root instance. Mount the adapter inside a plugin to give the Beavory routes hooks that the rest of your app does not get:

```ts
import Fastify from "fastify";
import { BeavoryServer } from "@beavory/server/fastify";
import beavory from "./index.js";

const PORT = 3000;

const app = Fastify();
app.get("/health", async () => ({ ok: true }));

await app.register(async (agents) => {
  agents.addHook("onRequest", async (_request, reply) => {
    reply.header("cache-control", "no-store");
  });
  await new BeavoryServer({ app: agents, beavory, prefix: "/beavory" }).init();
});

await app.listen({ port: PORT });
```

The hook runs for `/beavory/api/...` only; `/health` is not affected. Use this for logging, headers or a rate limit that applies to the Agents alone.

## Body limit

The Beavory routes use your app's `bodyLimit`. Fastify's default is 1 MiB, so a long conversation history or a large input can answer 413 `PayloadTooLarge` sooner than in the other hosts, which accept 16 MiB:

```ts
import Fastify from "fastify";

const BODY_LIMIT_BYTES = 16 * 1024 * 1024;

const app = Fastify({ bodyLimit: BODY_LIMIT_BYTES });
```

The answer is Beavory's envelope, for example `Request body exceeds 1048576 bytes`. Raise the limit for the whole app as above; the Beavory plugin has no limit option of its own.

Fastify also limits the length of a path parameter, 100 characters by default, and only the app's constructor can change it. Beavory routes accept IDs as long as the other hosts do, up to Node's header size limit (16 KiB). When your app's `routerOptions.maxParamLength` is lower than that, the plugin adds a wildcard route, `{prefix}/api/*`, that serves Beavory paths with longer IDs and hands any other path to your not-found handler. A route of your own at that path then fails to register; raise `maxParamLength` instead:

```ts
import { maxHeaderSize } from "node:http";
import Fastify from "fastify";

const app = Fastify({ routerOptions: { maxParamLength: maxHeaderSize } });
```

## Errors and unknown paths

- **Beavory errors keep their format.** The Beavory plugin sets its own error handler inside its scope, so its routes answer the [error envelope](index.md#errors) whatever your `setErrorHandler` does. Your handler still handles your routes.
- **Errors your hooks throw on Beavory routes** are answered by Beavory's handler: the status of your error is kept if it is a 4xx, with your message, or with `Runtime request failed` when the server has `exposeErrors: false`. To reject a request from a hook with your own message, answer with `reply.code(...).send(...)` instead of throwing.
- **Unknown paths are yours.** Beavory registers only its own routes, so `/beavory/api/nope` is answered by your app's not-found handler, or by Fastify's default 404.
- **Bodies are always JSON.** The Beavory scope replaces the content-type parsers with its own JSON parser. A write (`POST`, `PUT`, `PATCH`) whose `content-type` is not `application/json` or `application/*+json` answers 415 `UnsupportedMediaType` before authentication. Parsers you add to your app keep working for your routes.

## Allow browsers on other origins

Register `@fastify/cors` on your app before `init()`. It uses `fastify-plugin`, so it covers the Beavory routes and answers their preflight requests:

```ts
import cors from "@fastify/cors";
import Fastify from "fastify";
import { BeavoryServer } from "@beavory/server/fastify";
import beavory from "./index.js";

const app = Fastify();
await app.register(cors, { origin: ["https://app.example.com"], credentials: true });
await new BeavoryServer({ app, beavory, prefix: "/beavory" }).init();
```

[Extend the server with Fastify](extend-with-fastify.md#add-plugins) explains the options. Rate limits, security headers and every other plugin work the same way: everything on that page applies to your own app, with `app` in place of the `configure` scope.

## Shut down

`app.close()` runs the adapter's `shutdown()` through a Fastify `preClose` hook: Beavory's SSE streams end, and Beavory routes answer 503 `Disposed` from then on. Fastify then closes the server and runs your `onClose` hooks. After that:

1. `await beavory.shutdown()` cancels graph runs still in progress, disposes Controllers and shuts down Agents.
2. Close your own database connections.

You can also call `server.shutdown()` yourself to stop serving Beavory while your app keeps running; Beavory paths then answer 503. A shut-down adapter cannot be initialized again: create a new one.

If `init()` fails, for example because a Controller failed to initialize, it rejects and the adapter shuts itself down. Calling `init()` after the app has booted rejects with Fastify's `AVV_ERR_ROOT_PLG_BOOTED`.

## Related

| Goal | Start here |
| --- | --- |
| Require credentials | [Authentication](auth.md) |
| Add CORS, rate limits, hooks and parsers | [Extend the server with Fastify](extend-with-fastify.md) |
| Call the routes from an app | [Client](../client/index.md) |
| Compare hosts | [Choose a host](index.md#choose-a-host) |

See [Framework adapters](../../reference/server.md#beavoryserver) in the Server API reference.
