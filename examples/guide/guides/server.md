---
title: Serve agents over HTTP
description: Host Agents and Controllers with @tessar/server, standalone or inside an existing Fastify, Express or Hono app.
---

# Serve agents over HTTP

Goal: expose an Agent over HTTP and SSE, then add conversation Sessions.

Prerequisites: a project from the [installation](../getting-started/installation.md) page and an Agent like the one in the [quick start](../getting-started/quick-start.md). Read [Agents](../concepts/agents.md) and [Sessions and threads](../concepts/sessions-and-threads.md) for the model behind the routes.

## 1. Install the server

```sh
npm install @tessar/server
```

## 2. Export a runtime

Create `src/index.ts` and export a `Tessar` instance:

```ts
import { Tessar } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

export default new Tessar({ agents: [assistant] });
```

`src/agents/assistant.ts` exports your Agent as `assistant`: for example, the quick start's `agent` without its `generate` and `stream` calls. `npx @tessar/cli generate agent assistant` also creates that file, with a `createAssistantAgent(model)` factory: add an `assistant` export that calls it with your model.

`new Tessar()` registers runtimes. It never opens a port. Registering `agents` does not create Controllers or Sessions.

Graphs register beside them as `graphs: [{ graph, store }]`, which adds the `/api/graphs` routes. See [Serve graphs over HTTP](graph.md#6-serve-graphs-over-http).

## 3. Start the standalone host

```ts
// src/server.ts
import tessar from "./index.js";

const server = await tessar.listen(); // or tessar.listen(8080, "0.0.0.0")
console.log(`Tessar listening at ${server.url}`);
process.once("SIGINT", () => void server.shutdown());
```

`tessar.listen(port?, hostname?)` registers the routes on Fastify and listens on `127.0.0.1:4117` by default; port `0` picks a free port. Call it once per runtime. Build and run it like any Node program, for example `npm run build && node --env-file=.env dist/server.js`. `server.shutdown()` closes HTTP and shuts the runtime down.

Configure the rest with `server: { prefix, openapiPath, auth, fastifyOptions, configure }`. Defaults are an empty prefix and `/openapi.json`. Use `fastifyOptions` for Fastify constructor settings, and `configure(app)` to add routes, hooks and plugins before listening:

```ts
export default new Tessar({
  agents: [assistant],
  server: {
    fastifyOptions: { logger: true },
    configure(app) {
      app.get("/health", async () => ({ ok: true }));
    },
  },
});
```

## 4. Check it works

```sh
curl http://127.0.0.1:4117/api/agents
curl -X POST http://127.0.0.1:4117/api/agents/assistant/generate \
  -H "content-type: application/json" \
  -d '{"input":"Say hello."}'
```

The first call lists agent descriptors. The second runs the Agent once and returns the result. `POST /api/agents/:agentId/stream` runs it as an SSE stream.

## 5. Add Sessions with a Controller

Sessions, threads and records need a Controller, because it owns storage and plugins. Register one instead of the bare Agent:

```ts
import { Controller } from "@tessar/core";
import { Tessar } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

const support = new Controller({ id: "support", agent: assistant, plugins: [] });
export default new Tessar({ controllers: [support] });
```

You can pass both `agents` and `controllers`, but never register the same Agent twice. Controllers do not appear in URLs. Session routes sit under the Agent:

| Route | Purpose |
| --- | --- |
| `POST /api/agents/:agentId/sessions` | Create a Session |
| `POST .../sessions/:sessionId/threads` | Create a Thread |
| `PUT .../sessions/:sessionId/thread` | Select a Thread with `{ threadId }` |
| `GET .../sessions/:sessionId/state/stream` | Observe state over SSE |
| `POST .../sessions/:sessionId/follow-up` | Queue input; answers 202 |
| `PUT .../sessions/:sessionId/model` | Switch model |

An Agent descriptor has `links.sessions` only when it is registered through a Controller. For any other Agent, session routes answer 404 `SessionsNotSupported`. Discover the link instead of building it:

```ts
const base = "http://127.0.0.1:4117";
const agents = await fetch(`${base}/api/agents`).then(r => r.json());
const sessionsPath = base + agents.find(agent => agent.links.sessions).links.sessions;
const session = await fetch(sessionsPath, {
  method: "POST", headers: { "content-type": "application/json" }, body: "{}",
}).then(r => r.json());
const sessionPath = `${sessionsPath}/${encodeURIComponent(session.id)}`;
await fetch(`${sessionPath}/threads`, {
  method: "POST", headers: { "content-type": "application/json" }, body: "{}",
});

const events = new EventSource(`${sessionPath}/state/stream`);
events.addEventListener("state.changed", event => {
  console.log(JSON.parse(event.data).payload.state);
});
await fetch(`${sessionPath}/follow-up`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ input: "Hello" }),
});
```

Open the state stream before submitting input. Follow-up returns a receipt, not the answer; the answer arrives as state. Reconnecting never resubmits input. Persisted unfinished work needs an explicit `POST .../resume` or `.../recover`, and `POST .../abort` cancels the running execution. See [State and checkpoints](../concepts/state-and-checkpoints.md) for what survives a restart.

Session handles and their live state are held in the process that serves them. If you run several processes or replicas, route all requests for one Session, including `/state/stream`, to the same process (sticky routing by Session ID). Other processes share only what is persisted in storage, not live state changes.

## 6. Embed in an existing app

Use the same runtime with an adapter. The application owns listening, middleware and auth:

```ts
import express from "express";
import { TessarServer } from "@tessar/server/express";
import tessar from "./index.js";

const app = express();
app.use(express.json());
const server = new TessarServer({ app, tessar, prefix: "/tessar" });
await server.init();
const listener = app.listen(3000);
```

Fastify uses `@tessar/server/fastify` and Hono uses `@tessar/server/hono`; both take the same options. Call `init()` before the app starts. With `prefix: "/tessar"`, the API starts at `/tessar/api` and the OpenAPI document is at `/tessar/openapi.json`. Shut down in order: `await server.shutdown()`, close your listener, `await tessar.shutdown()`, then close your own database clients.

Who may call which Agent is your decision. In an integrated app, protect the mounted routes with your own middleware. For a self-hosted server, see [Authenticate server requests](auth.md).

## Next steps

- Call this server from a browser or Node app with the [client guide](client.md).
- Add [persistent storage](storage.md) to the Controller.
- The [server package README](../../../packages/server/README.md) covers lifecycle, errors and custom adapters.
- Reference: the [HTTP API](../reference/http-api.md) and the [event list](../reference/events-and-hooks.md).
