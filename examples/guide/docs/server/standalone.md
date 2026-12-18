---
title: Standalone
description: Run Tessar as its own HTTP service with tessar.listen(), configure Fastify and shut down cleanly.
---

# Standalone

Goal: run the runtime from [Export a runtime](index.md#export-a-runtime) as its own HTTP service.

## 1. Start the host

```ts
// src/server.ts
import tessar from "./index.js";

const server = await tessar.listen(); // or tessar.listen(8080, "0.0.0.0")
console.log(`Tessar listening at ${server.url}`);
process.once("SIGINT", () => void server.shutdown());
```

`tessar.listen(port?, hostname?)` registers the routes on Fastify and listens on `127.0.0.1:4117` by default; port `0` picks a free port. Call it once per runtime; a second call rejects with `AlreadyListening`. If `listen()` fails, for example because the port is in use, it rejects with the original error and keeps the runtime, so you can call it again.

Build and run it like any Node program, for example `npm run build && node --env-file=.env dist/server.js`.

## 2. Configure Fastify

Configure the rest with `server: { prefix, openapiPath, auth, fastifyOptions, configure }`. Defaults are an empty prefix and `/openapi.json`. `fastifyOptions` goes to the Fastify constructor. `configure(app)` runs before listening, inside the configured prefix, and accepts native routes, plugins, hooks, schemas, decorators and error handlers:

```ts
export default new Tessar({
  agents: [assistant],
  server: {
    fastifyOptions: { logger: true },
    configure(app) {
      app.addHook("onRequest", async (_request, reply) => {
        reply.header("x-service", "assistant");
      });
      app.get("/health", async () => ({ ok: true }));
    },
  },
});
```

A hook added directly to `app` also applies to the built-in routes below that scope. Registered plugins follow Fastify's own encapsulation rules. To require credentials on the built-in routes, set `server.auth`: see [Authentication](auth.md).

## 3. Check it works

```sh
curl http://127.0.0.1:4117/api/agents
curl -X POST http://127.0.0.1:4117/api/agents/assistant/generate \
  -H "content-type: application/json" \
  -d '{"input":"Say hello."}'
```

The first call lists agent descriptors. The second runs the Agent once and returns the result. `POST /api/agents/:agentId/stream` runs it as an SSE stream. The OpenAPI document is at `/openapi.json`.

## Shut down

`server.shutdown()` stops HTTP and SSE, then calls `tessar.shutdown()`, which disposes registered Controllers and shuts down independent Agents. Database connections you passed to storage plugins stay yours: close them after shutdown.
