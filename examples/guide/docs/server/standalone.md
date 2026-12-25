---
title: Standalone
description: Run Beavory as its own HTTP service with beavory.listen() — how the host is built, choosing the port and address, prefix and OpenAPI path, Fastify options, running behind a proxy and shutting down cleanly.
---

# Standalone

The standalone host runs your `Beavory` runtime as its own HTTP service. `beavory.listen()` creates a [Fastify](https://fastify.dev) server, registers the Beavory routes and starts listening; you write no server code. Use it when Beavory is the whole service. It is still a full Fastify server: you add routes, plugins and hooks through `server.configure`, as [Extend the server with Fastify](extend-with-fastify.md) shows. To add Beavory to an app you already run, use an [adapter](index.md#choose-a-host) instead.

## Quickstart

Start from the runtime in `src/index.ts`, as in [Serve agents over HTTP](index.md#quickstart). `src/server.ts`:

```ts
import beavory from "./index.js";

const PORT = Number(process.env.PORT ?? 8080);
const HOSTNAME = "0.0.0.0";

const server = await beavory.listen(PORT, HOSTNAME);
console.log(`Beavory listening at ${server.url}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await server.shutdown(); // stops HTTP and SSE, then runs beavory.shutdown()
    // Close your own database connections here.
  });
}
```

Build and run it, then list the Agents:

```sh
npm run build && node --env-file=.env dist/server.js
curl http://127.0.0.1:8080/api/agents
```

The server prints `Beavory listening at http://127.0.0.1:8080`: with `0.0.0.0`, Fastify reports the loopback address, but the server accepts connections on every interface. `curl` prints a JSON array with one descriptor per Agent: its `id`, model, instructions, limits and `links`. When the process gets `SIGINT` (Ctrl+C) or `SIGTERM` (a container stop), `server.shutdown()` ends open streams, closes the server and disposes the runtime.

## What `listen()` builds

`beavory.listen(port?, hostname?)` runs these steps, in order:

1. Checks the address and the `prefix` and `openapiPath` options.
2. Waits for every registered Controller to initialize. A Controller that fails to initialize makes `listen()` reject with its error.
3. Creates the Fastify server with `server.fastifyOptions`.
4. Registers a scope under `server.prefix` and calls `server.configure(app)` with it. An `async` `configure` is awaited, and an error it throws makes `listen()` reject.
5. Registers the Beavory routes and the OpenAPI document in a child of that scope.
6. Starts listening and resolves with `{ url, shutdown }`.

Because the Beavory routes are a child of the scope `configure` receives, hooks you add there also run for them. [Extend the server with Fastify](extend-with-fastify.md#how-configure-fits-in-fastify) explains what that means for routes, plugins and error handlers.

## Choose the port and address

`listen()` uses `127.0.0.1:4117` when you pass nothing.

- **`127.0.0.1`** accepts connections from your machine only. That is the safe default for development: an open server on a laptop is not reachable from the network.
- **`"0.0.0.0"`** accepts connections on every interface. Use it in a container or on a server, as in the quickstart; without it, a container's port mapping reaches nothing.
- **Port `0`** picks a free port. Read the real address from `server.url`. Tests use this to run several servers at once.

`listen()` rejects in these cases:

| Cause | Error |
| --- | --- |
| A port outside 0–65535 or an empty hostname | `InvalidConfiguration` |
| A second `listen()` on the same runtime | `AlreadyListening` |
| `listen()` after `beavory.shutdown()` | `Disposed` |
| The port is in use, or the address cannot be bound | Node's error, such as `EADDRINUSE` |
| A route of yours that duplicates a Beavory route | Fastify's `FST_ERR_DUPLICATED_ROUTE` |

When listening fails, `listen()` closes only what it opened. The runtime stays usable, so you can call `listen()` again, for example on another port. One runtime has one standalone host: the host's `shutdown()` also shuts the runtime down.

## Set the prefix and the OpenAPI path

`server.prefix` moves every route under a path. `server.openapiPath` moves the OpenAPI document, relative to the prefix:

```ts
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

export default new Beavory({
  agents: [assistant],
  server: {
    prefix: "/v1",
    openapiPath: "/docs/openapi.json",
  },
});
```

The Agents are now at `/v1/api/agents` and the document at `/v1/docs/openapi.json`. The paths in the document include the prefix, so tools that read it call the right URLs. Clients add the prefix to their base URL: `new BeavoryClient({ baseURL: "https://example.com/v1" })`.

A path starts with `/`, has no trailing slash, query or fragment, and `openapiPath` must lie outside `/api`. Anything else throws `InvalidConfiguration` when `listen()` starts. Requests outside the prefix get Fastify's 404.

## Configure Fastify

Everything about the HTTP server goes in the `server` option of `Beavory`:

```ts
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

const BODY_LIMIT_BYTES = 4 * 1024 * 1024;

export default new Beavory({
  agents: [assistant],
  server: {
    fastifyOptions: {
      logger: true,
      bodyLimit: BODY_LIMIT_BYTES,
    },
    configure(app) {
      app.get("/health", async () => ({ ok: true }));
    },
  },
});
```

- **`fastifyOptions`** goes to the Fastify constructor: `logger`, `trustProxy`, `bodyLimit`, timeouts, `https`, `http2`, `genReqId` and every other [Fastify server option](https://fastify.dev/docs/latest/Reference/Server/). `logger: true` logs each request and response with Fastify's logger, pino.
- **`configure(app)`** receives the Fastify scope under the prefix, so you can add any route, plugin, hook, decorator or handler. [Extend the server with Fastify](extend-with-fastify.md) covers each.

The body limit has a trap. The Beavory routes accept bodies up to 16 MiB by default, but routes you add in `configure` use Fastify's own default, 1 MiB. Setting `fastifyOptions.bodyLimit`, as above, sets one limit for both. A body over the limit answers 413: `PayloadTooLarge` in Beavory's error envelope on Beavory routes, Fastify's `FST_ERR_CTP_BODY_TOO_LARGE` on yours.

The host also raises Fastify's limit on route parameter length, so long Session and Thread IDs fit in a URL. Pass `routerOptions` in `fastifyOptions` to change it.

## Run behind a proxy

In production the server usually sits behind a load balancer or reverse proxy that terminates TLS. Three settings matter:

```ts
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

export default new Beavory({
  agents: [assistant],
  server: {
    fastifyOptions: { trustProxy: true },
    configure(app) {
      app.addHook("onRequest", async (_request, reply) => {
        reply.header("x-accel-buffering", "no"); // ask nginx not to buffer SSE responses
      });
    },
  },
});
```

- **`trustProxy`** makes Fastify read `X-Forwarded-Proto`, `X-Forwarded-Host` and `X-Forwarded-For`. The URL that `server.auth` providers and your hooks see then carries the client's protocol and host, and `request.ip` the client's address. Set it only when a proxy you control is in front, because clients can send those headers too.
- **Buffering.** A proxy that buffers responses holds SSE events back until the buffer fills, so the client sees nothing for a while and then everything at once. Turn buffering off for the Beavory paths. nginx honors the `X-Accel-Buffering: no` header set above; other proxies have their own setting.
- **Idle timeouts.** A Session's state stream is silent between turns, and Beavory sends no keep-alive messages. Raise the proxy's read timeout for `/api/` paths, or let clients [reconnect](../client/reconnect.md#reconnect-a-stream).

To serve TLS from Node instead, pass `https: { key, cert }` in `fastifyOptions`.

## Shut down

`server.shutdown()`, from the quickstart:

1. ends open SSE streams;
2. closes the Fastify server, which runs your `onClose` hooks, and at the same time calls `beavory.shutdown()`, which cancels graph runs still in progress and stores them as `cancelled`, disposes every registered Controller and shuts down each independent Agent.

Both parts of step 2 run even if one fails. If any fails, `shutdown()` rejects with an `AggregateError` that holds each error. Calling it again returns the same promise, so two signal handlers do not shut down twice.

Database connections and graph stores you passed in stay open, because they are yours: close them after `shutdown()` resolves. A turn that was still running when the process stopped stays recorded as unfinished in [storage](../../integrations/storage.md). It does not continue by itself after a restart; a client continues it with `recover`, as [Storage overview](../storage/index.md) explains.

## Related

| Goal | Start here |
| --- | --- |
| Add routes, CORS, rate limits and other Fastify plugins | [Extend the server with Fastify](extend-with-fastify.md) |
| Require credentials | [Authentication](auth.md) |
| Call the server from an app | [Client](../client/index.md) |
| Run several processes | [Run several processes](index.md#run-several-processes) |
| Add Beavory to an existing app instead | [Fastify](fastify.md), [Express](express.md), [Hono](hono.md) |

See [`listen()`](../../reference/server.md#listen) and [`ServerOptions`](../../reference/server.md#constructor) in the Server API reference.
