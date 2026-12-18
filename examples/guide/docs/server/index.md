---
title: Serve agents over HTTP
description: Serve your Agents, Sessions and graphs over HTTP and SSE with @tessar/server, and choose between the standalone host, a framework adapter and a custom adapter.
---

# Serve agents over HTTP

`@tessar/server` puts your Agents on HTTP. You register them on a `Tessar` instance, which is the runtime, and then serve it: on its own port with `listen()`, or inside an Express, Fastify or Hono app you already have. Every host serves the same routes, with server-sent events (SSE) for streaming and an OpenAPI document.

## Quickstart

You need an Agent, such as the one from the [quick start](../quick-start.md), in `src/agents/assistant.ts`:

```ts
import { Agent } from "@tessar/core";
import { OpenAIChat } from "@tessar/openai";

export const assistant = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
  instructions: "You are a concise assistant.",
});
```

Install the server:

```sh
npm install @tessar/server
```

Register the Agent in `src/index.ts`. Export the runtime as the default export; the [CLI](../cli.md) and the host pages import it from here:

```ts
import { Tessar } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

export default new Tessar({ agents: [assistant] });
```

Serve it in `src/server.ts`:

```ts
import tessar from "./index.js";

const server = await tessar.listen();
console.log(`Tessar listening at ${server.url}`);
process.once("SIGINT", () => void server.shutdown());
```

Build and run it, then call the Agent:

```sh
npm run build && node --env-file=.env dist/server.js
curl -X POST http://127.0.0.1:4117/api/agents/assistant/generate \
  -H "content-type: application/json" \
  -d '{"input":"Say hello."}'
```

The `curl` call runs the Agent once and prints the result as JSON. `GET /api/agents` lists the registered Agents, and the OpenAPI document is at `/openapi.json`.

- `new Tessar()` only registers. It never opens a port, and it creates no Controllers or Sessions.
- Without [authentication](auth.md), every route is open. `listen()` binds to `127.0.0.1` by default, so only your machine can reach it.

## Choose a host

| Host | Use it when | Page |
| --- | --- | --- |
| Standalone, `tessar.listen()` | Tessar is the whole service. You get a Fastify server that you can still extend with routes, plugins and hooks. | [Standalone](standalone.md) |
| Framework adapter | You already have an Express, Fastify or Hono app and want the Tessar routes inside it, under a path such as `/tessar`. Your app keeps its port, middleware and lifecycle. | [Express](express.md), [Fastify](fastify.md), [Hono](hono.md) |
| Custom adapter | Your framework is not one of those three. You write one small class that passes Web `Request`s to Tessar. | [Custom adapter](custom-adapter.md) |

The routes, authentication and OpenAPI document are the same on every host. Only where your own routes and middleware go differs; see [Extend the server with Fastify](extend-with-fastify.md) for the standalone host.

## Add Sessions with a Controller

Routes for Sessions, Threads and records need a [Controller](../controller.md), because it owns storage and plugins. Register the Controller instead of the bare Agent:

```ts
import { Controller } from "@tessar/core";
import { Tessar } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

const support = new Controller({ id: "support", agent: assistant });

export default new Tessar({ controllers: [support] });
```

- The Agent keeps its own URL, `/api/agents/assistant`. Controller IDs never appear in URLs.
- The Agent's descriptor in `GET /api/agents` gets a `links.sessions` path. Without a Controller, session routes answer 404 `SessionsNotSupported`.
- You can register both `agents` and `controllers`, but never the same Agent twice.

A client opens the Session's state stream, then sends input. The input route answers 202 with a receipt, and the answer arrives on the stream. Reconnecting the stream never sends the input again. The [client](../client.md#hold-a-conversation) wraps these routes; the [HTTP API](../../reference/http-api.md#sessions) lists them.

The Controller uses in-memory storage until you add a storage plugin; see [Persist conversations](../../integrations/storage.md).

## Serve graphs

Register each [graph](../graph.md) with its store beside your Agents:

```ts
export default new Tessar({ agents: [assistant], graphs: [{ graph: report, store }] });
```

This adds the `/api/graphs` routes. See [Serve graphs over HTTP](../graph.md#serve-graphs-over-http).

## Run several processes

A Session's live state is held in the process that serves it. If you run several processes or replicas, send every request for one Session, including its state stream, to the same process (sticky routing by Session ID). Processes share only what is saved in storage.

## Next steps

| Goal | Start here |
| --- | --- |
| Change the port, configure Fastify, shut down cleanly | [Standalone](standalone.md) |
| Add your own routes, plugins and hooks | [Extend the server with Fastify](extend-with-fastify.md) |
| Require credentials and separate users' data | [Authentication](auth.md) |
| Call the server from a browser or Node.js | [Client](../client.md) |
| Keep Sessions across restarts | [Persist conversations](../../integrations/storage.md) |

The [Server API reference](../../reference/server.md) lists every option, and the [HTTP API reference](../../reference/http-api.md) lists every route.
