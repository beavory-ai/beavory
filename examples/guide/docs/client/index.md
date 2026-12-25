---
title: Client overview
description: "Call your Beavory server from a browser or Node.js."
---

# Client overview

`@beavory/client` calls the routes of a [Beavory server](../server/index.md) from a browser or Node.js. It gives you typed methods for Agents, Sessions, Threads, records and graphs, reads server-sent events (SSE) as `for await` loops, and returns plain JSON. Its only peer dependency is `zod`, for `outputSchema`, and it imports nothing from zod at run time, so it adds little to a web bundle and never pulls in the runtime, the server or zod. It does not run Agents itself: every method is one HTTP request to a server you run.

## Quickstart

Start a server first, for example the [standalone host](../server/standalone.md) on its default address with the `assistant` Agent from [Serve agents over HTTP](../server/index.md#quickstart). Then install the client:

```sh
npm install @beavory/client zod
```

`src/client.ts` lists the Agents and asks one a question:

```ts
import { BeavoryClient } from "@beavory/client";

const client = new BeavoryClient({ baseURL: "http://127.0.0.1:4117" });

const agents = await client.listAgents();
console.log(agents.map((agent) => agent.id));

const result = await client.getAgent("assistant").generate("Where is order 42?");
if (result.status !== "completed") throw new Error(result.error?.code ?? result.status);
const answer = result.messages.at(-1);
const text = answer?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("") ?? "";
console.log(result.status, text);
```

Build and run it with `npm run build && node dist/client.js`. It prints something like:

```text
[ 'assistant' ]
completed Order 42 has shipped and should arrive on Friday.
```

Here is what happened:

1. `new BeavoryClient()` checked `baseURL` and made no request.
2. `listAgents()` sent `GET /api/agents` and returned the descriptors: `id`, model, instructions, limits and `links`.
3. `getAgent("assistant")` built a handle without a request. Its `generate()` sent `POST /api/agents/assistant/generate` and waited for the whole run, tool calls included.
4. `result` is the run's outcome as JSON: `status`, `threadId`, `streamId`, `usage` and every message of the run in `messages`. The answer is the text of the last message.

## When to use the client

| You are | Use |
| --- | --- |
| Writing a web app, another service or a script that talks to a Beavory server | `@beavory/client` |
| Calling the server from a language other than TypeScript | The [HTTP API](../../reference/http-api.md) and its OpenAPI document |
| Running the Agent in the same process | The [Agent](../agents/index.md) or a [Session](../sessions/index.md) directly, no server |

## Connect to a server

```ts
import { BeavoryClient } from "@beavory/client";

const client = new BeavoryClient({ baseURL: "https://example.com/beavory" });
```

- **`baseURL` is the server origin plus any prefix** the server uses, without `/api`: the client adds `/api` itself. With the server mounted at `prefix: "/beavory"`, as above, `listAgents()` calls `https://example.com/beavory/api/agents`.
- **It must be an `http` or `https` URL** without a query, a fragment or credentials. Anything else throws `BeavoryClientError` with code `InvalidConfiguration` from the constructor.
- **Handles are free.** `getAgent(id)`, `getGraph(id)`, `sessions.get(id)` and `thread.get(id)` make no request; they build the URL for later calls. An ID that is empty, `.` or `..` throws `InvalidConfiguration` at once, and an ID the server does not know fails on the first request with 404.
- **One client per server** is enough. It holds no connection or state besides its options.

## Choose a call

| You want | Call | Why |
| --- | --- | --- |
| One answer, no UI updates | `agent.generate()` | One request, one JSON result |
| One answer, shown as it is written | `agent.stream()` | Snapshots while the run goes on |
| A conversation that continues | `sessions.create()`, `state.stream()`, `followUp()` | The server keeps history and queues input; the stream survives reconnects |
| A multi-step workflow with stored runs | `getGraph().run()` or `.stream()` | Runs are stored and can wait for a person |

## In this section

| Page | What it covers |
| --- | --- |
| [Types from your server](types.md) | Give the client the types of your Agents and graphs. |
| [Authentication and CORS](auth-and-cors.md) | Send a token or a cookie, and allow your web app's origin. |
| [Run Agents](agents.md) | Ask an Agent once, or stream its run. |
| [Sessions](sessions.md) | Hold a conversation, reload it and manage its Threads and models. |
| [Reconnect](reconnect.md) | Pick up a conversation after the connection drops. |
| [Suspend and resume](suspend-and-resume.md) | Show a pending question in the browser and send the answer back. |
| [Cancel runs](cancel.md) | Stop a run from the browser. |
| [Run graphs](graphs.md) | Start, stream and resume a graph over HTTP. |
| [Store records](records.md) | Write and read your own JSON records through the server. |
| [Client errors](errors.md) | Tell a network problem from an answer of the server, and handle both. |

## Related

| Goal | Start here |
| --- | --- |
| Protect the routes the client calls | [Authentication](../server/auth.md) |
| Render streamed state | [Streaming](../agents/streaming.md) |
| Map an error code to its HTTP status | [Errors](../../reference/errors.md#http-status-mapping) |
| See the route each method calls | [HTTP API](../../reference/http-api.md) |

The [Client API reference](../../reference/client.md) lists every method, option and type.
