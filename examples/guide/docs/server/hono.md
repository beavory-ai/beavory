---
title: Hono
description: Serve Tessar's HTTP and SSE routes from an existing Hono app with @tessar/server/hono.
---

# Hono

`@tessar/server/hono` adds the Tessar routes to a Hono app you already run. Your app keeps its middleware and server; Tessar answers only the paths under its prefix.

## Quickstart

Start from the runtime in `src/index.ts`, as in [Serve agents over HTTP](index.md#quickstart). This example serves Hono on Node with `@hono/node-server`; use whatever server your project already has.

```sh
npm install @tessar/server hono @hono/node-server
```

`src/app.ts`:

```ts
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { TessarServer } from "@tessar/server/hono";
import tessar from "./index.js";

const PORT = 3000;

const app = new Hono();
// Your own middleware goes here and runs before Tessar.
app.get("/health", (c) => c.json({ ok: true }));

const server = new TessarServer({ app, tessar, prefix: "/tessar" });
await server.init();
const listener = serve({ fetch: app.fetch, port: PORT });

process.once("SIGTERM", async () => {
  await server.shutdown();
  await new Promise((resolve) => listener.close(resolve));
  await tessar.shutdown();
});
```

Build and run it, then list the Agents:

```sh
npm run build && node --env-file=.env dist/app.js
curl http://localhost:3000/tessar/api/agents
```

## How it fits in your app

- **One middleware.** `init()` adds one `app.use("*")` middleware that answers Tessar paths and passes every other request on.
- **Order.** Middleware you add before `init()` runs first, for Tessar paths too. [`server.auth`](auth.md) from the `Tessar` options still checks the Tessar routes after your middleware.
- **Bodies.** If your middleware already read the request body, Tessar replays Hono's cached copy. Tessar limits bodies to 16 MiB.
- **`server.configure` and `server.fastifyOptions`** are for the standalone host. The adapter ignores them, because you own the app.

## Shut down

Shut down in this order, as the quickstart does:

1. `await server.shutdown()` ends Tessar SSE streams. Later requests to Tessar paths answer 503 `Disposed`.
2. Close your server.
3. `await tessar.shutdown()` disposes Controllers and Agents.
4. Close your own database connections.

## Next steps

| Goal | Start here |
| --- | --- |
| Require credentials | [Authentication](auth.md) |
| Call the routes from an app | [Client](../client.md) |
| Connect a framework without an adapter | [Custom adapter](custom-adapter.md) |

See [Framework adapters](../../reference/server.md#framework-adapters) in the Server API reference.
