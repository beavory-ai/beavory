---
title: Serve agents over HTTP
description: What @tessar/server does, a complete server for a support Agent, when to serve over HTTP instead of calling the Agent directly, which host to pick, and where to go next.
---

# Serve agents over HTTP

`@tessar/server` lets a browser, a mobile app or another service call your Agents over HTTP. You register Agents on a `Tessar` runtime and serve it: on its own port, or inside an Express, Fastify or Hono app you already run. You get JSON routes, server-sent events (SSE) for streaming and an OpenAPI document without writing a route yourself.

## Quickstart

This support Agent looks up orders. Put it in `src/agents/assistant.ts`:

```ts
import { Agent } from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { OpenAIChat } from "@tessar/openai";
import { z } from "zod";

const getOrder = createTool({
  name: "get_order",
  description: "Look up an order by its number.",
  inputSchema: z.object({ orderId: z.string() }),
  execute: ({ orderId }) => ({ orderId, status: "shipped", eta: "Friday" }),
});

export const assistant = new Agent({
  id: "assistant",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You answer questions about orders. Use get_order to check an order.",
  tools: { getOrder },
});
```

Register it in `src/index.ts`. Export the runtime as the default export; the [CLI](../cli.md) and the other server pages import it from here:

```ts
import { Tessar } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

export default new Tessar({ agents: [assistant] });
```

Serve it from `src/server.ts`:

```ts
import tessar from "./index.js";

const server = await tessar.listen();
console.log(`Tessar listening at ${server.url}`);
process.once("SIGINT", () => void server.shutdown());
```

Install the server, build, run, and ask the Agent:

```sh
npm install @tessar/server
npm run build && node --env-file=.env dist/server.js
curl -X POST http://127.0.0.1:4117/api/agents/assistant/generate \
  -H "content-type: application/json" \
  -d '{"input":"Where is order 42?"}'
```

- The response is the outcome of `agent.generate()` as JSON, as in [Agents](../agents.md#quickstart): `status`, and in `output` every message of the run, ending with the answer. `GET /api/agents` lists the registered Agents, and the OpenAPI document is at `/openapi.json`.
- `new Tessar()` only registers. It never opens a port, and it creates no Controllers or Sessions.
- Without [authentication](auth.md), every route is open. `listen()` binds to `127.0.0.1:4117` by default, so only your machine can reach it.

## When to use the server

Use the server when code outside your Node.js process must call the Agent. Every host serves the same routes, authentication and OpenAPI document; they differ only in who owns the HTTP server.

| You need | Use |
| --- | --- |
| Run the Agent from your own code: a script, a job, a handler you already wrote | The [Agent](../agents.md) directly. No server needed. |
| A service whose only job is to serve your Agents | The standalone host, `tessar.listen()`, as above. It is a Fastify server you can still extend. See [Standalone](standalone.md). |
| Tessar routes under a path such as `/tessar` in an Express, Fastify or Hono app you already run | A framework adapter: [Express](express.md), [Fastify](fastify.md) or [Hono](hono.md). Your app keeps its port, middleware and lifecycle. |
| Another framework | A [custom adapter](custom-adapter.md): one small class that passes Web `Request`s to Tessar. |

## Add Sessions with a Controller

Conversations that last need a [Controller](../controller.md), because it owns storage and plugins. Register the Controller instead of the bare Agent:

```ts
import { Controller } from "@tessar/core";
import { Tessar } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

const support = new Controller({ id: "support", agent: assistant });

export default new Tessar({ controllers: [support] });
```

- The Agent keeps its URL, `/api/agents/assistant`, and now also has Session, Thread and record routes. Without a Controller those routes answer 404 `SessionsNotSupported`.
- The runtime initializes the Controller for you and disposes it when it shuts down.
- A client opens the Session's state stream first, then sends input; the answer arrives on the stream. The [client](../client.md#hold-a-conversation) does this for you.
- The Controller keeps Sessions in memory until you add [storage](../../integrations/storage.md). With several processes, send every request for one Session, including its state stream, to the same process: live state stays in the process that serves it.

## Expand your server

| Goal | Start here |
| --- | --- |
| Change the port or address, pass Fastify options, shut down cleanly | [Standalone](standalone.md) |
| Add your own routes, CORS, rate limits and hooks | [Extend the server with Fastify](extend-with-fastify.md) |
| Require credentials and keep each user's data separate | [Authentication](auth.md) |
| Call the server from a browser or Node.js | [Client](../client.md) |
| Keep Sessions across restarts | [Persist conversations](../../integrations/storage.md) |
| Serve graphs and their runs | [Graphs: serve graphs over HTTP](../graph.md#serve-graphs-over-http) |
| Find a route, its body and its status codes | [HTTP API reference](../../reference/http-api.md) |

Every option and method is in the [Server API reference](../../reference/server.md).
