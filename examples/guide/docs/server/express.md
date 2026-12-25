---
title: Express
description: Mount Beavory's HTTP and SSE routes in an existing Express app with @beavory/server/express — middleware order, body parsers and their limits, CORS, proxies, errors and shutdown.
---

# Express

`@beavory/server/express` adds the Beavory routes to an Express app you already run. Your app keeps its port, middleware, error handling and lifecycle; Beavory adds one middleware that answers only the paths under its prefix and passes every other request on. It works with Express 4 and 5.

## Quickstart

Start from the runtime in `src/index.ts`, as in [Serve agents over HTTP](index.md#quickstart), and install Express:

```npm
npm install @beavory/server express
```

`src/app.ts`:

```ts
import express from "express";
import { BeavoryServer } from "@beavory/server/express";
import beavory from "./index.js";

const PORT = 3000;

const app = express();
app.use(express.json());
// Your own middleware, such as logging or CORS, goes here and runs before Beavory.

const server = new BeavoryServer({ app, beavory, prefix: "/beavory" });
await server.init();

app.get("/health", (_request, response) => response.json({ ok: true }));
const listener = app.listen(PORT);

process.once("SIGTERM", async () => {
  await server.shutdown(); // ends Beavory SSE; later Beavory requests answer 503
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

- **`init()`** waits for the runtime's Controllers to initialize, then adds the Beavory middleware with `app.use()`. Call it before the app takes requests.
- **The middleware answers** `/beavory/api`, every path below it and `/beavory/openapi.json`. Every other request goes to `next()`, so `/health`, added after `init()`, still works.
- **The adapter never listens.** Your `app.listen()` owns the port, and closing it stays your job, as the quickstart does.

## How it fits in your app

- **Order is registration order.** Middleware you add before `init()` runs first, for Beavory paths too: logging, CORS, rate limits or a check of your own. Middleware you add after `init()` never sees a Beavory path, because Beavory answers it.
- **Authentication runs inside Beavory.** [`server.auth`](auth.md) from the `Beavory` options checks the Beavory routes after your middleware. If your app already authenticates every request, for example with a session cookie, you can reuse that check in an `AuthProvider`; see [Write your own provider](auth.md#write-your-own-provider).
- **`server.configure` and `server.fastifyOptions` are ignored**, because you own the app.
- **`prefix` and `openapiPath`** default to `server.prefix` and `server.openapiPath` from the `Beavory` options; the adapter's options override them.

## Body parsers and limits

Beavory accepts a request body in either form:

- **Already parsed.** If a parser such as `express.json()` ran first and read the body, Beavory takes the parsed value.
- **Raw.** If nothing read the body, Beavory reads it from the request stream and limits it to 16 MiB, answering 413 `PayloadTooLarge` above that.

A parser that runs first enforces its own limit, and that limit wins. `express.json()` defaults to 100 kB, so a request with a long history or a large input fails there, with Express's own 413 page, before Beavory sees it. Raise the parser's limit, or mount the parser on your own paths only:

```ts
import express from "express";

const JSON_BODY_LIMIT = "16mb";

const app = express();
app.use(express.json({ limit: JSON_BODY_LIMIT }));
// Or parse JSON only where your own routes need it:
app.use("/app", express.json());
```

`express.json()` parses only requests whose `content-type` is JSON. Beavory itself accepts writes (`POST`, `PUT`, `PATCH`) only with `content-type: application/json` or another `application/*+json` type, and answers 415 `UnsupportedMediaType` before authentication otherwise, even when a parser such as `express.urlencoded()` or `express.text()` already read the body.

## Allow browsers on other origins

Browser apps on another origin need CORS. Beavory has no CORS option and no route for the browser's preflight `OPTIONS` request; a preflight that reaches Beavory answers 404. Register a CORS middleware, such as [`cors`](https://github.com/expressjs/cors), before `init()`; it answers the preflight itself:

```ts
import cors from "cors";
import express from "express";
import { BeavoryServer } from "@beavory/server/express";
import beavory from "./index.js";

const app = express();
app.use(cors({ origin: ["https://app.example.com"], credentials: true, allowedHeaders: ["authorization", "content-type"] }));
await new BeavoryServer({ app, beavory, prefix: "/beavory" }).init();
```

Allow `authorization` and `content-type`, because the client sends JSON and usually a bearer token. `credentials: true` is needed when the browser sends cookies.

## Errors and proxies

- **Beavory answers its own errors** in the [error envelope](index.md#errors), including unknown paths under its prefix: `/beavory/api/nope` answers 404 `NotFound` in the envelope. Your Express error handler sees only failures while a response is being written, such as a broken pipe outside a client disconnect.
- **Errors raised before Beavory** come from your middleware and are answered by your error handler, in your format. A body parser's 413 is one of them.
- **Behind a proxy**, set Express's [`trust proxy`](https://expressjs.com/en/guide/behind-proxies.html) setting. Beavory builds the URL that auth providers see from `request.protocol` and the `host` header, so without it they see `http` where the client used `https`. An invalid `host` header answers 400 `InvalidRequest`.
- **Compression** middleware such as `compression` can buffer output, which holds SSE events back until the buffer fills. Make sure it skips `text/event-stream` responses, or mount it on your own paths only.

## Shut down

Shut down in this order, as the quickstart does:

1. `await server.shutdown()` ends Beavory SSE streams. Later requests to Beavory paths answer 503 `Disposed`; the middleware stays in place.
2. Close your listener. Open SSE connections would keep it from closing, which is why step 1 comes first.
3. `await beavory.shutdown()` cancels graph runs still in progress, disposes Controllers and shuts down Agents.
4. Close your own database connections.

The adapter never listens, closes your listener or changes `process.exitCode`. A shut-down adapter cannot be initialized again, and an `init()` that failed, for example because a Controller failed to initialize, leaves the adapter shut down.

## Related

| Goal | Start here |
| --- | --- |
| Require credentials | [Authentication](auth.md) |
| Call the routes from an app | [Client](../client/index.md) |
| Use Fastify or Hono instead | [Fastify](fastify.md), [Hono](hono.md) |
| Compare hosts | [Choose a host](index.md#choose-a-host) |

See [Framework adapters](../../reference/server.md#beavoryserver) in the Server API reference.
