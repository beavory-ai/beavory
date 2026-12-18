---
title: Standalone
description: Run Tessar as its own HTTP service with tessar.listen(), choose the port and address, configure Fastify and shut down cleanly.
---

# Standalone

The standalone host runs your `Tessar` runtime as its own HTTP service. `tessar.listen()` creates a [Fastify](https://fastify.dev) server, registers the Tessar routes and starts listening. Use it when Tessar is the whole service; to add Tessar to an app you already run, use an [adapter](index.md#when-to-use-the-server) instead.

## Quickstart

Start from the runtime in `src/index.ts`, as in [Serve agents over HTTP](index.md#quickstart). `src/server.ts`:

```ts
import tessar from "./index.js";

const PORT = Number(process.env.PORT ?? 8080);
const HOSTNAME = "0.0.0.0";

const server = await tessar.listen(PORT, HOSTNAME);
console.log(`Tessar listening at ${server.url}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await server.shutdown(); // stops HTTP and SSE, then runs tessar.shutdown()
    // Close your own database connections here.
  });
}
```

Build and run it, then list the Agents:

```sh
npm run build && node --env-file=.env dist/server.js
curl http://127.0.0.1:8080/api/agents
```

## Choose the port and address

`tessar.listen(port?, hostname?)` listens on `127.0.0.1:4117` when you pass nothing.

- `127.0.0.1` accepts connections from your machine only. In a container or on a server, pass `"0.0.0.0"`, as above.
- Port `0` picks a free port. Read the address from `server.url`.
- Call `listen()` once per runtime. A second call rejects with `AlreadyListening`.
- If listening fails, for example because the port is in use, `listen()` rejects with the original error and leaves the runtime usable, so you can call it again.

## Configure Fastify

Everything about the HTTP server goes in the `server` option of `Tessar`:

```ts
import { Tessar } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

export default new Tessar({
  agents: [assistant],
  server: {
    prefix: "/v1",
    fastifyOptions: { logger: true },
    configure(app) {
      app.get("/health", async () => ({ ok: true }));
    },
  },
});
```

- `prefix` moves every route under a path. Here the Agents are at `/v1/api/agents` and the OpenAPI document at `/v1/openapi.json`.
- `fastifyOptions` goes to the Fastify constructor, for options such as `logger`, `trustProxy`, `bodyLimit` and `https`.
- `configure(app)` receives the Fastify instance, so you can add any route, plugin or hook. [Extend the server with Fastify](extend-with-fastify.md) shows how.

## Shut down

`server.shutdown()`, from the quickstart:

1. ends open SSE streams and closes the Fastify server;
2. calls `tessar.shutdown()`, which cancels graph runs still in progress, disposes every registered Controller and shuts down each independent Agent.

Database connections and graph stores you passed in stay open: close them after `shutdown()` resolves. Calling `shutdown()` again returns the same promise.

## Next steps

| Goal | Start here |
| --- | --- |
| Add routes, CORS, rate limits and other Fastify plugins | [Extend the server with Fastify](extend-with-fastify.md) |
| Require credentials | [Authentication](auth.md) |
| Call the server from an app | [Client](../client.md) |
| Run several processes | [Add Sessions with a Controller](index.md#add-sessions-with-a-controller) |

See [`listen()`](../../reference/server.md#listen) and [`ServerOptions`](../../reference/server.md#constructor) in the Server API reference.
