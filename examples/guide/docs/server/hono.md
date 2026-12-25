---
title: Hono
description: Serve Beavory's HTTP and SSE routes from an existing Hono app with @beavory/server/hono — middleware order, request bodies, CORS, serving on Node and shutdown.
---

# Hono

`@beavory/server/hono` adds the Beavory routes to a [Hono](https://hono.dev) app you already run. Your app keeps its middleware, routes and server; Beavory adds one middleware that answers only the paths under its prefix and passes every other request on. Hono already works with Web `Request` and `Response` objects, the same ones Beavory uses, so the adapter hands requests through without converting them.

## Quickstart

Start from the runtime in `src/index.ts`, as in [Serve agents over HTTP](index.md#quickstart). This example serves Hono on Node with `@hono/node-server`; use whatever server your project already has.

```npm
npm install @beavory/server hono @hono/node-server
```

`src/app.ts`:

```ts
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { BeavoryServer } from "@beavory/server/hono";
import beavory from "./index.js";

const PORT = 3000;

const app = new Hono();
// Your own middleware goes here and runs before Beavory.
app.get("/health", (c) => c.json({ ok: true }));

const server = new BeavoryServer({ app, beavory, prefix: "/beavory" });
await server.init();
const listener = serve({ fetch: app.fetch, port: PORT });

process.once("SIGTERM", async () => {
  await server.shutdown();
  await new Promise((resolve) => listener.close(resolve));
  await beavory.shutdown();
});
```

Build and run it, then list the Agents:

```sh
npm run build && node --env-file=.env dist/app.js
curl http://localhost:3000/beavory/api/agents
curl http://localhost:3000/health
```

The first `curl` answers the Agent list, the second `{"ok":true}`.

- **`init()`** waits for the runtime's Controllers to initialize, then adds the Beavory middleware with `app.use("*")`. Call it before the server takes requests.
- **The middleware answers** `/beavory/api`, every path below it and `/beavory/openapi.json`, and calls `next()` for everything else.
- **The adapter never listens.** `serve()` owns the port here; Beavory never starts or stops it.

`@beavory/server` needs Node.js 24.22.1 or later, so serve the app on Node, as above. The Beavory runtime runs in the same process as Hono.

## How it fits in your app

- **Order is registration order.** Hono runs middleware in the order you add it. Middleware added before `init()` runs first, for Beavory paths too. Routes and middleware added after `init()` never see a Beavory path, because Beavory answers it without calling `next()`.
- **Authentication runs inside Beavory.** [`server.auth`](auth.md) from the `Beavory` options checks the Beavory routes after your middleware.
- **Unknown paths under the prefix** answer Beavory's 404 `NotFound` envelope, for example `/beavory/api/nope`.
- **`server.configure` and `server.fastifyOptions` are ignored**, because you own the app.
- **`prefix` and `openapiPath`** default to `server.prefix` and `server.openapiPath` from the `Beavory` options; the adapter's options override them.

## Request bodies

Every `POST`, `PUT` and `PATCH` to a Beavory route must send `content-type: application/json` (parameters such as `charset` are allowed, and so is any `application/*+json` type), even when the route takes no body; any other type, or none, answers 415 `UnsupportedMediaType` before authentication.

Beavory reads the body of each request itself and limits it to 16 MiB, answering 413 `PayloadTooLarge` above that. If middleware of yours already read the body, for example with `await c.req.json()` to log it, the request's own body is used up. The adapter then replays the copy that Hono cached, so Beavory still gets the full body.

Hono's [`bodyLimit`](https://hono.dev/docs/middleware/builtin/body-limit) middleware sets a lower limit if you need one. Add it before `init()`, scoped to the Beavory paths:

```ts
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

const BEAVORY_BODY_LIMIT_BYTES = 1024 * 1024;
const PAYLOAD_TOO_LARGE = 413;

const app = new Hono();
app.use("/beavory/api/*", bodyLimit({
  maxSize: BEAVORY_BODY_LIMIT_BYTES,
  onError: (c) => c.json({ error: "Request body too large" }, PAYLOAD_TOO_LARGE),
}));
```

## Allow browsers on other origins

Beavory has no route for the browser's preflight `OPTIONS` request; a preflight that reaches Beavory answers 404. Add Hono's [`cors`](https://hono.dev/docs/middleware/builtin/cors) middleware before `init()`; it answers the preflight itself:

```ts
import { Hono } from "hono";
import { cors } from "hono/cors";
import { BeavoryServer } from "@beavory/server/hono";
import beavory from "./index.js";

const app = new Hono();
app.use("/beavory/*", cors({
  origin: ["https://app.example.com"],
  credentials: true,
  allowHeaders: ["authorization", "content-type"],
}));
await new BeavoryServer({ app, beavory, prefix: "/beavory" }).init();
```

Allow `authorization` and `content-type`, because the client sends JSON and usually a bearer token. `credentials: true` is needed when the browser sends cookies.

## Disconnects and streams

The adapter passes Hono's request on with its `signal`. With `@hono/node-server`, that signal aborts when the client disconnects, so an SSE viewer that leaves is detached at once; its run goes on. If you serve Hono another way, check that its server aborts the request's signal on disconnect.

Middleware that buffers or rewrites responses, such as compression, holds SSE events back. Keep it off the Beavory paths, or make sure it streams `text/event-stream` responses.

## Shut down

Shut down in this order, as the quickstart does:

1. `await server.shutdown()` ends Beavory SSE streams. Later requests to Beavory paths answer 503 `Disposed`; the middleware stays in place.
2. Close your server. Open SSE connections would keep it from closing, which is why step 1 comes first.
3. `await beavory.shutdown()` cancels graph runs still in progress, disposes Controllers and shuts down Agents.
4. Close your own database connections.

A shut-down adapter cannot be initialized again, and an `init()` that failed leaves the adapter shut down.

## Related

| Goal | Start here |
| --- | --- |
| Require credentials | [Authentication](auth.md) |
| Call the routes from an app | [Client](../client/index.md) |
| Connect a framework without an adapter | [Custom adapter](custom-adapter.md) |
| Compare hosts | [Choose a host](index.md#choose-a-host) |

See [Framework adapters](../../reference/server.md#beavoryserver) in the Server API reference.
