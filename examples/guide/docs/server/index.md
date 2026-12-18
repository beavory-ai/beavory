---
title: Server
description: Expose Agents, Controllers and graphs over HTTP and SSE with @tessar/server, standalone or inside an existing Express, Fastify or Hono app.
---

# Server

`@tessar/server` serves your Agents over HTTP and SSE. You register runtimes on a `Tessar` instance once, then either run its standalone host or mount it in an application you already have. Every host serves the same built-in routes and OpenAPI document.

Prerequisites: a project from the [installation](../installation.md) page and an Agent like the one in the [quick start](../quick-start.md). Read [Agents](../agents.md) and [Sessions and threads](../sessions-and-threads.md) for the model behind the routes.

## Install

```sh
npm install @tessar/server
```

## Export a runtime

Create `src/index.ts` and export a `Tessar` instance:

```ts
import { Tessar } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

export default new Tessar({ agents: [assistant] });
```

`src/agents/assistant.ts` exports your Agent as `assistant`: for example, the quick start's `agent` without its `generate` and `stream` calls. `npx @tessar/cli generate agent assistant` also creates that file, with a `createAssistantAgent(model)` factory: add an `assistant` export that calls it with your model.

`new Tessar()` registers runtimes. It never opens a port. Registering `agents` does not create Controllers or Sessions.

Graphs register beside them as `graphs: [{ graph, store }]`, which adds the `/api/graphs` routes. See [Serve graphs over HTTP](../graph.md#7-serve-graphs-over-http).

## Choose a host

| Host | Use it when | Page |
| --- | --- | --- |
| Standalone | Tessar is the whole service. `tessar.listen()` runs Fastify for you. | [Standalone](standalone.md) |
| Express | You already have an Express app. | [Express](express.md) |
| Fastify | You already have a Fastify app. | [Fastify](fastify.md) |
| Hono | You already have a Hono app. | [Hono](hono.md) |
| Another framework | Bridge its requests to Web `Request` and `Response`. | [Custom adapter](custom-adapter.md) |

The standalone host reads `server: { prefix, openapiPath, auth, fastifyOptions, configure }` from the `Tessar` options. Adapters read `prefix`, `openapiPath` and `auth` from the same place, and their own `prefix` and `openapiPath` options override them.

## Add Sessions with a Controller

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

Open the state stream before submitting input. Follow-up returns a receipt, not the answer; the answer arrives as state. Reconnecting never resubmits input. Persisted unfinished work needs an explicit `POST .../resume` or `.../recover`, and `POST .../abort` cancels the running execution. See [State and checkpoints](../state-and-checkpoints.md) for what survives a restart.

## Run several processes

Session handles and their live state are held in the process that serves them. If you run several processes or replicas, route all requests for one Session, including `/state/stream`, to the same process (sticky routing by Session ID). Other processes share only what is persisted in storage, not live state changes.

## Next steps

- Call this server from a browser or Node app with the [client](../client.md).
- Add your own routes and Fastify plugins with [Custom routes and Fastify](custom-routes.md).
- Require credentials with [Authentication](auth.md).
- Add [persistent storage](../../integrations/storage.md) to the Controller.
- Reference: the [HTTP API](../../reference/http-api.md) and the [event list](../../reference/events-and-hooks.md).
