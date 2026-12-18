---
title: Fastify
description: Register Tessar's HTTP and SSE routes as a plugin in an existing Fastify app with @tessar/server/fastify.
---

# Fastify

`@tessar/server/fastify` registers the Tessar routes as a plugin in a Fastify app you already run. Your app keeps its port, hooks and plugins. If Tessar is the whole service, the [standalone host](standalone.md) gives you a Fastify app without this setup.

## Quickstart

Start from the runtime in `src/index.ts`, as in [Serve agents over HTTP](index.md#quickstart), and install Fastify:

```sh
npm install @tessar/server fastify
```

`src/app.ts`:

```ts
import Fastify from "fastify";
import { TessarServer } from "@tessar/server/fastify";
import tessar from "./index.js";

const PORT = 3000;

const app = Fastify({ logger: true });
// Your own hooks, plugins and routes go here.
app.get("/health", async () => ({ ok: true }));

const server = new TessarServer({ app, tessar, prefix: "/tessar" });
await server.init();
await app.listen({ port: PORT });

process.once("SIGTERM", async () => {
  await app.close(); // also shuts down the adapter and ends Tessar SSE
  await tessar.shutdown();
});
```

Build and run it, then list the Agents:

```sh
npm run build && node --env-file=.env dist/app.js
curl http://localhost:3000/tessar/api/agents
```

## How it fits in your app

- **A child plugin.** `init()` registers the Tessar routes in a plugin under `prefix`. Hooks and `fastify-plugin` plugins of the parent scope, such as `@fastify/cors`, also run for them. Call `init()` before the app is ready, as above.
- **Body limit.** The Tessar routes use your app's `bodyLimit`. Fastify's own default is 1 MiB.
- **Errors.** Tessar sets its own error handler inside its plugin, so its routes keep their error format. Your `setErrorHandler` handles your routes.
- **Authentication.** [`server.auth`](auth.md) from the `Tessar` options checks the Tessar routes after your hooks.
- **`server.configure` and `server.fastifyOptions`** are for the standalone host. The adapter ignores them, because you own the app.

## Shut down

`app.close()` ends Tessar SSE streams through a Fastify `preClose` hook, then closes the server. Then call `tessar.shutdown()` to dispose Controllers and Agents, and close your own database connections last.

## Next steps

| Goal | Start here |
| --- | --- |
| Add CORS, rate limits and other plugins | [Extend the server with Fastify](extend-with-fastify.md); the same plugins work in your own app |
| Require credentials | [Authentication](auth.md) |
| Call the routes from an app | [Client](../client.md) |

See [Framework adapters](../../reference/server.md#framework-adapters) in the Server API reference.
