---
title: Express
description: Mount Tessar's HTTP and SSE routes in an existing Express app with @tessar/server/express.
---

# Express

`@tessar/server/express` adds the Tessar routes to an Express app you already run. Your app keeps its port, middleware and error handling; Tessar answers only the paths under its prefix.

## Quickstart

Start from the runtime in `src/index.ts`, as in [Serve agents over HTTP](index.md#quickstart), and install Express:

```sh
npm install @tessar/server express
```

`src/app.ts`:

```ts
import express from "express";
import { TessarServer } from "@tessar/server/express";
import tessar from "./index.js";

const PORT = 3000;

const app = express();
app.use(express.json());
// Your own middleware, such as auth or logging, goes here and runs before Tessar.

const server = new TessarServer({ app, tessar, prefix: "/tessar" });
await server.init();

app.get("/health", (_request, response) => response.json({ ok: true }));
const listener = app.listen(PORT);

process.once("SIGTERM", async () => {
  await server.shutdown(); // ends Tessar SSE; later Tessar requests answer 503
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

- **One middleware.** `init()` adds one `app.use()` middleware. Requests outside `/tessar/api` and `/tessar/openapi.json` go on to `next()`.
- **Order.** Middleware you add before `init()` runs first, for Tessar paths too. [`server.auth`](auth.md) from the `Tessar` options still checks the Tessar routes after your middleware.
- **Body parsers.** Tessar accepts a body that `express.json()` already parsed, or reads the raw body itself. It limits its own reads to 16 MiB, but a parser that runs before it must enforce its own limit.
- **`server.configure` and `server.fastifyOptions`** are for the standalone host. The adapter ignores them, because you own the app.

## Shut down

Shut down in this order, as the quickstart does:

1. `await server.shutdown()` ends Tessar SSE streams. Later requests to Tessar paths answer 503 `Disposed`.
2. Close your listener.
3. `await tessar.shutdown()` disposes Controllers and Agents.
4. Close your own database connections.

The adapter never listens, closes your listener or changes `process.exitCode`.

## Next steps

| Goal | Start here |
| --- | --- |
| Require credentials | [Authentication](auth.md) |
| Call the routes from an app | [Client](../client.md) |
| Use Fastify or Hono instead | [Fastify](fastify.md), [Hono](hono.md) |

See [Framework adapters](../../reference/server.md#framework-adapters) in the Server API reference.
