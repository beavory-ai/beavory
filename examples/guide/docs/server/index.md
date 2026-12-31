---
title: Serve agents over HTTP
description: What @beavory/server exposes for registered Agents, Controllers and graphs, how a request and a stream flow through it, how errors reach the caller, and how to choose between the standalone host, a framework adapter and a custom adapter.
---

# Serve agents over HTTP

`@beavory/server` lets a browser, a mobile app or another service call your Agents over HTTP. You register Agents, [Controllers](../controller.md) and [graphs](../graph/index.md) on a `Beavory` runtime, then serve it: on its own port, or inside an Express, Fastify or Hono app you already run. Every host serves the same JSON routes, the same server-sent event (SSE) streams and an OpenAPI document, so you write no route for the runtime yourself. Beavory serves what you registered and nothing more: it creates no Controllers or Sessions for you, and who may call what stays your decision.

## Quickstart

This support Agent looks up orders. Put it in `src/agents/assistant.ts`:

```ts
import { Agent } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { OpenAIChat } from "@beavory/openai";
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
  tools: { get_order: getOrder },
});
```

Register it in `src/index.ts`. Export the runtime as the default export; the [CLI](../cli.md) and the other server pages import it from here:

```ts
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

export default new Beavory({ agents: [assistant] });
```

Serve it from `src/server.ts`:

```ts
import beavory from "./index.js";

const server = await beavory.listen();
console.log(`Beavory listening at ${server.url}`);
process.once("SIGINT", () => void server.shutdown());
```

Install the server, build, run, and ask the Agent:

```sh
npm install @beavory/server
npm run build && node --env-file=.env dist/server.js
curl -X POST http://127.0.0.1:4117/api/agents/assistant/generate \
  -H "content-type: application/json" \
  -d '{"input":"Where is order 42?"}'
```

The server prints `Beavory listening at http://127.0.0.1:4117`. The `curl` call runs `assistant.generate("Where is order 42?")` on the server and answers with its outcome as JSON:

```text
{
  "threadId": "8f0c…",
  "streamId": "2b7e…",
  "status": "completed",
  "reason": null,
  "startedAt": "2026-…",
  "endedAt": "2026-…",
  "messages": [ …the tool call, the tool result, then the answer… ],
  "text": "Order 42 has shipped and should arrive on Friday.",
  "tools": [ { "toolName": "get_order", "arguments": { "orderId": "42" }, "status": "succeeded", … } ],
  "output": null,
  "usage": { … },
  "interrupt": null,
  "error": null
}
```

Here is what happened:

1. `new Beavory()` checked the registration and started initializing. It never opens a port, and it creates no Controllers or Sessions.
2. `listen()` started a [Fastify](https://fastify.dev) server on `127.0.0.1:4117`, the default address, so only your machine can reach it.
3. The request matched `POST /api/agents/:agentId/generate`. The server checked the body, called `generate()` and sent the outcome. `text` is the answer, `tools` lists the tool runs and `messages` holds every message of the run, as in [Agents](../agents/index.md#read-the-output).

`GET /api/agents` lists the registered Agents, and the OpenAPI document is at `/openapi.json`. Without [authentication](auth.md), every route is open to anyone who can reach the port.

## When to use the server

Use the server when code outside your Node.js process must call the Agent. Inside your own process, call the Agent directly: HTTP adds a network hop and JSON encoding and gives you nothing in return.

| You need | Use |
| --- | --- |
| Run the Agent from your own code: a script, a job, a handler you already wrote | The [Agent](../agents/index.md) or a [Session](../sessions/index.md) directly. No server. |
| A browser, mobile app or other service that calls your Agents | The server, called with [`@beavory/client`](../client/index.md) or any HTTP client |
| A service whose only job is to serve your Agents | The [standalone host](standalone.md), `beavory.listen()` |
| Beavory routes inside an Express, Fastify or Hono app you already run | A framework adapter: [Express](express.md), [Fastify](fastify.md) or [Hono](hono.md) |
| Another framework | A [custom adapter](custom-adapter.md) |

## What the server exposes

Every route lives under `/api`, behind an optional `prefix`. What appears depends on what you register.

| You register | Routes you get |
| --- | --- |
| `agents: [agent]` | `/api/agents/:agentId`: describe the Agent, list its tools, `generate` and `stream` (new input, or a `resume` of a paused direct run), send a signal and abort a run |
| `controllers: [controller]` | Everything above for the Controller's Agent, including `recover` of a direct run, plus Sessions, Threads, history, execution records and JSON records under `/api/agents/:agentId/sessions` and `/records` |
| `graphs: [graph]` | `/api/graphs/:graphId`: run, stream, resume, list, inspect, abort and delete runs |
| `evals` | `/api/evals`: datasets, cases, experiments and their results, scores of real runs and feedback. See [Server and client](../evals/server-and-client.md) |

The [HTTP API reference](../../reference/http-api.md) lists every route with its body and status codes. A few rules hold for all of them:

- **IDs are path segments.** An Agent's URL uses its `id`. Controllers never appear in URLs: their Sessions sit under their Agent.
- **Bodies are strict JSON.** A body field or query parameter that the route does not know answers 400 `InvalidRequest`, so a typo fails loudly instead of being ignored.
- **Results keep their SDK shape.** `generate` answers the same outcome as `agent.generate()`, a state route the same `RuntimeState` as `session.state.get()`, and lists a page of `{ items, nextCursor }`. Class instances such as a `Session` become plain descriptors with their `id`, `scope` and settings.
- **Statuses follow the action.** Creating a Session, Thread or record answers 201. Queuing input with `follow-up`, `resume` or `recover` answers 202 with a receipt, because the work happens later. Commands that return nothing, such as `abort` and `dispose`, answer 204.
- **The OpenAPI document** at `openapiPath` (default `/openapi.json`) describes these routes, their bodies and their error responses, as OpenAPI 3.1. It covers the Beavory routes only, not routes you add yourself, and `server.auth` does not protect it.

Each registration is checked when you create the runtime. An Agent registered twice, or both directly and through a Controller, or a runtime with nothing registered, throws `InvalidConfiguration` from `new Beavory()`. Subagents that a plugin creates are not registered, so they get no routes.

## Add Sessions with a Controller

Conversations that last need a [Controller](../controller.md), because it owns storage and plugins. Register the Controller instead of the bare Agent:

```ts
import { Controller } from "@beavory/core";
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

const support = new Controller({ id: "support", agent: assistant });

export default new Beavory({ controllers: [support] });
```

- **The Agent keeps its URL**, `/api/agents/assistant`, and gains the Session, Thread and record routes. Its descriptor in `GET /api/agents` now has `links.sessions`, so a client can find out whether an Agent supports Sessions. For an Agent without a Controller, those routes answer 404 `SessionsNotSupported`.
- **The runtime initializes the Controller for you** before the first request, and disposes it when it shuts down. `listen()` and an adapter's `init()` wait for initialization; if a Controller fails to initialize, they reject.
- **A conversation runs over two requests.** The client opens the Session's state stream, `GET .../sessions/:sessionId/state/stream`, then sends input with `POST .../follow-up`. The `follow-up` answers 202 at once with a receipt; the answer arrives as state on the stream. The [client](../client/sessions.md#hold-a-conversation) does this for you.
- **The Controller keeps Sessions in memory** until you pass a [`storage`](../storage.md#choose-storage) to `Beavory`. With storage, a Session survives a restart: the next request for it reopens it from storage.

You can register `agents` and `controllers` together. Independent Agents stay independent: they answer `generate` and `stream`, but never gain a Session, a queue or stored history from the server. If your own code calls a Controller's Agent before `listen()` or an adapter's `init()` has run, await `controller.initialize()` first.

Without the client, a conversation over plain HTTP looks like this. Run the stream in one terminal and the rest in another:

```sh
BASE=http://127.0.0.1:4117/api/agents/assistant/sessions
SESSION=$(curl -s -X POST $BASE -H "content-type: application/json" -d '{}' | jq -r .id)
curl -s -X POST $BASE/$SESSION/threads -H "content-type: application/json" -d '{"title":"Order help"}'

# Terminal 1: watch the state
curl -N $BASE/$SESSION/state/stream

# Terminal 2: send input
curl -s -X POST $BASE/$SESSION/follow-up -H "content-type: application/json" -d '{"input":"Where is order 42?"}'
```

The stream prints the current state at once, then a `state.changed` event for each change of the turn. The `follow-up` call prints a receipt, `{"streamId":"…","threadId":"…"}`. Reconnecting the stream never sends input again, and work that a restart cut off continues only when a client calls `POST .../resume` or `.../recover`. `POST .../recover` with `{"streamId":"…"}` also retries a turn that ended `failed`, while it is still the Thread's latest work. `POST .../abort` stops the running turn and drops the queue; with a receipt's `{"streamId":"…"}` it cancels only that input, queued or running.

## Serve graphs

A [graph](../graph/index.md) runs over HTTP, and each run is stored:

```ts
import { LibsqlStorage } from "@beavory/libsql";
import { Beavory } from "@beavory/server";
import Database from "libsql";
import { assistant } from "./agents/assistant.js";
import { report } from "./graph.js";

export default new Beavory({
  agents: [assistant],
  graphs: [report],
  storage: new LibsqlStorage({ database: new Database("./app.db") }),
});
```

- `POST /api/graphs/report/run` with `{ input, options }` waits for the run to finish or pause and answers its outcome. A failed or cancelled run is a result, not an HTTP error: it answers 200 with `status: "failed"` or `"cancelled"` and `error`.
- `POST /api/graphs/report/stream` takes the same body, names the run in a `beavory-run-id` header and sends every graph event in order, starting with `graph.started`.
- The same two routes continue a suspended run, with `{ resume: { runId, answers: [{ interrupt: { id }, value }] } }` instead of `input`, and a failed run, or a crashed run whose lease expired, with `{ recover: { runId } }`.
- Clients see a run's state and interrupts, never its checkpoint.
- One [`storage`](../storage.md#choose-storage) serves everything you register: graphs, Controllers and evals. Without it, runs are kept in memory and are lost when the process stops. See [Graphs: serve graphs over HTTP](../graph/server-and-cli.md#serve-graphs-over-http).

## How a request flows

Every host runs the same steps for a Beavory route:

1. **Your code runs first.** Hooks and middleware you registered on the host run before Beavory, for Beavory paths too. They can add headers, log, rate-limit or reject the request.
2. **The route is matched.** In the standalone host and the Fastify adapter, each Beavory route is a native Fastify route. In the Express, Hono and custom adapters, one handler answers every path under `prefix + "/api"` and the OpenAPI path, and passes all others on.
3. **The body is limited.** Bodies above the host's limit answer 413 `PayloadTooLarge`. The limit is 16 MiB, or `fastifyOptions.bodyLimit` on the standalone host. The Fastify adapter uses your app's `bodyLimit` (Fastify's default is 1 MiB), and a body parser you run before an Express adapter applies its own limit first.
4. **Credentials are checked**, if you set [`server.auth`](auth.md): the provider, then `authorize`, then `scope`. A request without valid credentials answers 401, a denied one 403.
5. **The request is validated** and the runtime is called: the Agent, the Session, the Thread or the graph store.
6. **The result is sent** as JSON, or as an SSE stream for `stream`, `state/stream` and the graph streams.

Because authentication happens in step 4, a hook in step 1 sees requests that will later fail with 401. Put checks that must run before Beavory's own in your hooks; put identity and data separation in `server.auth`.

## How streaming works over HTTP

Streaming routes answer `text/event-stream`. Two kinds of stream exist, and they behave differently.

**State streams** carry `state.changed` events. They come from `POST /api/agents/:agentId/stream`, for new input, a `resume` or a `recover`, and from `GET .../sessions/:sessionId/state/stream`. Each event holds the full [runtime state](../agents/streaming.md): status, messages, the message being written, tools, the pending interrupt, token usage, the outcome's reason and the error. A sample frame:

```text
event: state.changed
data: {"type":"state.changed","payload":{"state":{"status":"running","threadId":"…","streamId":"…","messages":[…],"currentMessage":{…},"tools":[],"interrupt":null,"usage":{"metrics":{…}},"reason":null,"queuedInputs":0,"error":null}},"streamId":"…","threadId":"…",…}
id: 3
```

- **Every event is a full snapshot**, so a client renders the latest one and never merges deltas. When a client reads slowly, the server skips intermediate snapshots and sends the latest one. Nothing is lost, because the latest snapshot contains everything before it.
- **A Session's state stream stays open between turns.** It starts with the current state, then sends each change of every turn. A `completed` status ends one turn, not the stream. The stream ends when the Session closes or the server shuts down.
- **A direct run's stream ends with the run**, after its last snapshot.
- **The ids come first, as headers.** `POST .../stream` answers with `beavory-stream-id` and `beavory-thread-id`, a Session's state stream with `beavory-thread-id` of its selected Thread, and a graph stream with `beavory-run-id`, before any event, percent-encoded. A client can abort the run before it reads anything; from a browser on another origin, expose these headers in your CORS setup.

**Graph streams** carry graph events: `graph.started`, `step.start`, `node.progress`, `node.end`, `step.end`, then `graph.suspended` or `graph.end`, whose `outcome` is the run's outcome without its checkpoint and with a safe `error`; `graph.end` covers completed, failed and cancelled runs. Each event is named by its own type, and every event is sent in order, none skipped.

For both kinds:

- **Disconnecting only stops viewing.** A client that closes the connection detaches from the stream. The run goes on and is recorded. To stop work, call the abort route: `POST .../streams/:streamId/abort` for an Agent run, `POST .../sessions/:sessionId/abort` for a Session, `POST /api/graphs/:graphId/runs/:runId/abort` for a graph run.
- **There is no replay.** The `id` field counts events within one connection; the server does not resume from a `Last-Event-ID`. A client that reconnects to a Session's state stream gets the current snapshot, which is all it needs. A direct run or a graph stream cannot be reattached: read the run's result afterwards instead. [Client: reconnect a stream](../client/sessions.md#reconnect) shows both.
- **There are no keep-alive messages.** A Session's stream is silent between turns. A proxy or load balancer with an idle timeout may close it; raise the timeout for these paths, or let the client reconnect.

## Errors

Every error answers with a JSON envelope:

```json
{
  "error": {
    "source": "beavory",
    "name": "BeavoryServerError",
    "code": "SessionsNotSupported",
    "message": "Agent assistant is not registered through a Controller, so it has no sessions, records or plugins",
    "retryable": false
  }
}
```

The status comes from the error:

- A Beavory error maps its `code` to a status: 400 for invalid requests, 401 and 403 from authentication, 404 for missing resources, 409 for state conflicts such as `ThreadNotSelected` or `SessionBusy`, or a `recover` on an Agent without a Controller (`RecoveryUnsupported`), 413 for bodies over the limit, 415 `UnsupportedMediaType` for a `POST`, `PUT` or `PATCH` without a JSON `content-type`, 429 when a Session's input queue is full and 503 when the runtime or storage is unavailable.
- A model provider error thrown by a route answers 502, like `InvalidModelStream` when a provider adapter yields an invalid stream, and a storage error 503. A provider failure inside a run is not thrown: it is the run's outcome (see below).
- Anything else answers 500.

The message is the original one, whether the error comes from Beavory, the model provider, a tool, a plugin or your database, so you see at once what went wrong. The server also prints the error with `console.error` when a request, a run or a tool fails, with the name of the tool or model.

That text can name hosts, accounts or tables. When people outside your team can call the server, hide it:

```ts
new Beavory({
  controllers: [support],
  server: { exposeErrors: false },
});
```

5xx answers, streamed states, `generate` outcomes and stored execution records then say `Runtime request failed`. They keep `source`, `name`, `code`, `details.status` and the names of the model or tool, and the server still prints the original. 4xx answers keep their message, because it tells the caller what to change. A tool's error also stays in the conversation as the tool's result, because the model reads it: throw errors from tools with text that the user may see.

When a run fails, how the caller learns of it depends on the route:

- **`generate`** answers 200 with the outcome whenever the run ran, so check `status`: `failed`, with `error`, when the model provider, a plugin, a tool policy or Beavory itself failed it; `stopped` when a limit or a hook ended it; `cancelled` when it was aborted; `suspended` when it waits for an answer; `interrupted` when a tool's outcome is unknown. To act on an error in code, read `source`, `name`, `code` and `details.status` rather than its text (for example `source: "provider"`, `details.status: 401` for a wrong API key). An error status (4xx or 5xx) means nothing ran or the outcome could not be stored: an invalid body, a denied request, `StorageUnavailable`.
- **State streams** have already answered 200 when the run fails. The last snapshot carries `status: "failed"` and the safe `error`.
- **Graph runs** answer 200 with `status: "failed"` or `"cancelled"` and `error`: a failed or cancelled run is stored like any other.

The full mapping is in [Errors: HTTP status mapping](../../reference/errors.md#http-status-mapping).

## Authentication and access control

Without `server.auth`, every Beavory route is open. Set it to require credentials on all of them:

```ts
import { JwtAuth } from "@beavory/auth-jwt";
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

export default new Beavory({
  agents: [assistant],
  server: {
    auth: {
      provider: new JwtAuth({ secret: process.env.JWT_SECRET! }),
      scope: (user) => ({ userId: user.sub }),
    },
  },
});
```

Beavory provides the contract and the checks: an `AuthProvider` interface, packages for API keys, JWT, Google, Clerk and Better Auth, an `authorize` callback and a `scope` that keeps each user's Sessions, Threads, records and graph runs apart. The policy is yours: which user may call which Agent, how tokens are issued and how users log in. `server.auth` does not cover the OpenAPI document or routes you add yourself. [Authentication](auth.md) explains each step.

## Choose a host

All hosts serve the same routes, apply `server.auth` and answer the same errors. They differ in who owns the HTTP server and where your own code goes.

| | Standalone | Fastify adapter | Express adapter | Hono adapter | Custom adapter |
| --- | --- | --- | --- | --- | --- |
| Start it with | `beavory.listen()` | `new BeavoryServer({ app, beavory }).init()` from `@beavory/server/fastify` | the same, from `/express` | the same, from `/hono` | your subclass of `BeavoryServerAdapter` |
| Who listens on the port | Beavory | Your app | Your app | Your server | Your app |
| Where your routes, hooks and plugins go | `server.configure(app)` | Your app | Your app | Your app | Your app |
| Server options | `server.fastifyOptions` | Your `Fastify()` call | Your app | Your app | Your app |
| Body limit for Beavory routes | 16 MiB, or `fastifyOptions.bodyLimit` | Your app's `bodyLimit` (default 1 MiB) | 16 MiB, plus any parser you run first | 16 MiB | 16 MiB |
| Unknown path under `/api` | Fastify's 404, or your not-found handler | Your app's 404 | Beavory's 404 envelope | Beavory's 404 envelope | Beavory's 404 envelope |
| Shutdown | `server.shutdown()` also disposes the runtime | `app.close()`, then `beavory.shutdown()` | `server.shutdown()`, close your listener, `beavory.shutdown()` | Same as Express | Same as Express |

- **Start standalone** when Beavory is the whole service. You still get the full Fastify API through `server.configure`; [Extend the server with Fastify](extend-with-fastify.md) shows routes, plugins, hooks and options.
- **Use an adapter** when the service already exists. Your app keeps its port, middleware, error handling and lifecycle, and Beavory answers only the paths under its prefix. `server.configure` and `server.fastifyOptions` are ignored, because you own the app.
- **Write a custom adapter** for any other framework. It is one method that hands Beavory a Web `Request` and sends back the `Response`.

`prefix`, `openapiPath` and `auth` come from the `server` option of `Beavory` on every host. An adapter's own `prefix` and `openapiPath` options override them. A path starts with `/` and has no trailing slash, query or fragment, and `openapiPath` must lie outside `/api`; anything else throws `InvalidConfiguration`.

## Run several processes

The server keeps each open Session, its live state and its streams in the process that serves it. Other processes share only what the Controller's storage holds.

- **Route each Session to one process.** With several processes or replicas, send every request for one Session, including its `state/stream`, to the same process, for example with sticky routing on the Session ID. A follow-up sent to process B never reaches a viewer connected to process A.
- **Use storage that all processes share**, such as PostgreSQL or MongoDB, so a Session can move to another process after a restart. See [Persist conversations](../../integrations/storage.md).
- **Idle Sessions leave memory on their own.** The server keeps up to 100 idle Sessions in memory, about 16 MiB of state, and closes the least recently used beyond that. A Session that runs, waits for an answer or has a viewer is never closed this way. The next request reopens a closed Session from the Controller's storage.

## Shut down

Shut down in this order, so no request reaches a runtime that is already gone:

1. Stop the HTTP side: `server.shutdown()` from `listen()` or from an adapter, or `app.close()` for the Fastify adapter. Open SSE streams end, and later Beavory requests answer 503 `Disposed`.
2. Close your own listener, if you have one.
3. `await beavory.shutdown()`. It cancels graph runs still in progress and stores them as `cancelled`, disposes each Controller and shuts down each independent Agent. The standalone host's `server.shutdown()` does this step for you.
4. Close your own database connections. Beavory never closes them.

## Related

| Goal | Start here |
| --- | --- |
| Change the port or address, pass Fastify options, shut down cleanly | [Standalone](standalone.md) |
| Add your own routes, CORS, rate limits and hooks | [Extend the server with Fastify](extend-with-fastify.md) |
| Add Beavory to an app you already run | [Fastify](fastify.md), [Express](express.md), [Hono](hono.md), [custom adapter](custom-adapter.md) |
| Require credentials and keep each user's data separate | [Authentication](auth.md) |
| Call the server from a browser or Node.js | [Client](../client/index.md) |
| Keep Sessions across restarts | [Persist conversations](../../integrations/storage.md) |
| Find a route, its body and its status codes | [HTTP API reference](../../reference/http-api.md) |

Every option and method is in the [Server API reference](../../reference/server.md).
