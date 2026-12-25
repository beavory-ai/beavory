---
title: Client overview
description: "Call your Beavory server from a browser or Node.js."
---
# Client overview

`@beavory/client` calls the routes of a [Beavory server](../server/index.md) from a browser or Node.js. It gives you typed methods for Agents, Sessions, Threads, records and graphs, reads server-sent events (SSE) as `for await` loops, and returns plain JSON. Its only peer dependency is `zod`, for `outputSchema`, and it imports nothing from zod at run time, so it adds little to a web bundle and never pulls in the runtime, the server or zod. It does not run Agents itself: every method is one HTTP request to a server you run.

## Quickstart

Start a server first, for example the [standalone host](../server/standalone.md) on its default address with the `assistant` Agent from [Serve agents over HTTP](../server/index.md#quickstart). Then install the client:

```npm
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

## Types from your server

The client can know your tools, contexts and graphs at compile time, so a typo is an error in your editor and not in production.

When the client project can import the server's types, as in a monorepo or through a shared types package, register the server's `Beavory` once, for example in `src/beavory-client.d.ts`:

```ts
import type beavory from "../../server/src/index.js";

declare module "@beavory/client" {
  interface Register { beavory: typeof beavory }
}
```

The import is type-only, so nothing from the server, core or zod reaches the client bundle. Every handle is then typed from what the server registers:

- **`getAgent(id)` and `getGraph(id)` take only registered ids.** Any other literal id is a compile error. An id typed only as `string`, such as one from `listAgents()`, gives a handle typed for any registered Agent or graph. With several registered Agents, such a handle's `resume` takes only an interrupt narrowed by `definitionId` first, because its answer type depends on the interruption.
- **`context` takes the `contextSchema` input** of the Agent or graph. It is required for new input, a `followUp()` or a new graph run when the schema has a required key.
- **Interrupts narrow by `definitionId`.** An outcome's or state's `interrupt` has the `payload` and `response` of its tool or interruption, and a `resume` answer's `value` must match the input of that interruption's `responseSchema`. Graph answers work the same way.
- **State and outcomes carry the server's types as JSON.** `state.tools` narrows `progress` and `output` by `toolName`, a graph run's input and outcome `state` follow its state schema, and its `interrupts` narrow by `definitionId`. Dates are ISO strings, as they arrive over HTTP.
- **`output` follows the call's `outputSchema`,** as in core: a completed call's `output` is the schema's output, `JsonValue | null` without one.

Without a `Register`, or with a `Beavory` that registers no Agents and no graphs, every type is plain JSON and any id compiles. A `Beavory` with Agents but no graphs (or the reverse) rejects every literal graph (or Agent) id, as the server does. An Agent whose id is only typed as a `string`, such as one made from a generated id, accepts every id. A client in a project that cannot import the server's types stays untyped.

## Authentication and CORS

A browser needs two things before it can call your server: proof of who the user is, and the server's permission for its origin.

### Authenticate requests

The client sends whatever credentials you give it; the server checks them. See [Authentication](../server/auth.md) for the server side.

```ts
import { BeavoryClient } from "@beavory/client";

const client = new BeavoryClient({
  baseURL: "https://example.com/beavory",
  headers: { Authorization: `Bearer ${process.env.BEAVORY_TOKEN}` },
});
```

The `headers` are copied when the client is created, so they suit a token that does not change, such as a service's API key. For tokens that expire, pass a `fetch` function that sets the current token on each request:

```ts
import { BeavoryClient } from "@beavory/client";
import { getAccessToken } from "./auth.js";

const client = new BeavoryClient({
  baseURL: "https://example.com/beavory",
  fetch: async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${await getAccessToken()}`);
    return fetch(input, { ...init, headers });
  },
});
```

`getAccessToken()` is yours: it returns a cached token and refreshes it before it expires. A stream reads the token once, when it opens; the server does not check it again while the stream stays open.

For cookie-based sessions, such as [Better Auth](../server/auth.md#choose-a-provider), pass `credentials: "include"` instead. The browser then sends its cookies with every request, including to another origin if the server allows it.

### Allow browser origins (CORS)

A browser app served from one origin, such as `https://app.example.com`, may call a server on another, such as `https://api.example.com`, only if the server allows it through CORS. Beavory has no CORS option; you add it with the host's usual tools:

- **Standalone host:** register `@fastify/cors` in `server.configure`; see [Extend the server with Fastify](../server/extend-with-fastify.md#allow-browsers-on-other-origins-cors).
- **Adapters:** add the framework's CORS middleware before `init()`; see [Fastify](../server/fastify.md#allow-browsers-on-other-origins), [Express](../server/express.md#allow-browsers-on-other-origins) and [Hono](../server/hono.md#allow-browsers-on-other-origins).

Whatever the host, the server must:

- **allow your app's origin**, by name when the browser sends cookies (`credentials: "include"`), because browsers refuse `*` with credentials;
- **allow the `content-type` and `authorization` headers.** The client sends `content-type: application/json` on every write, which the server requires, so every write makes the browser send a preflight `OPTIONS` request first;
- **answer that preflight.** Beavory has no route for `OPTIONS`, so the CORS middleware must answer it.
- **expose the `beavory-stream-id` and `beavory-thread-id` headers** (`Access-Control-Expose-Headers`, the `exposedHeaders` option of most CORS middleware), or a stream's `id` and `threadId` are `null` in the browser. A graph stream does not need `beavory-run-id` exposed: the client sends the run's id itself.

Streams use `fetch`, not `EventSource`, so the same rules and headers apply to them.

## Cancel runs

Closing a page does not stop the work on the server. A Stop button has to say so.

Every method takes a `signal`. On `agent.generate()` and `agent.stream()` it means what it means in core: aborting it cancels what the call runs.

```ts
const controller = new AbortController();
const timer = setTimeout(() => controller.abort("Took too long"), 30_000);
try {
  const result = await client.getAgent("assistant").generate("Summarize this report.", { signal: controller.signal });
  if (result.status === "cancelled") console.log("cancelled:", result.reason); // "Took too long"
} finally {
  clearTimeout(timer);
}
```

- **The client aborts the call on the server**, with the reason when it is a string. This works even before the server answers.
- **Then the call ends like a cancelled run in core.** The request stays open: `generate()` resolves with the outcome, status `cancelled` and your reason (or `completed` if the run finished first), and a stream yields the cancelled state and ends. A `stream()` aborted before its response still opens and ends that way.
- **A question is never cancelled.** Once the run stores a question for a person, the `signal` does nothing, as in core: the call answers `suspended`. A `resume` or `recover` aborted before it starts rejects with the signal's reason, and the question or the unfinished run stays as it was. To cancel a question, call `agent.abort(streamId)`.
- **When the abort does not reach the call, the request closes instead** and the call rejects with the signal's reason: the server refuses the abort, for example with 403, or does not find the call for 30 seconds, because its request never arrived or another server process runs it. A run that had started then goes on; stop it with `agent.abort(streamId)`.

Leaving a `for await` loop without aborting only closes the stream, and the run goes on.

A Session call's `signal` works as in core, on `followUp()`, `resume()` and `recover()`. Aborting it, during the call or after it returned, cancels only that call's execution: a queued input is dropped, a running one is cancelled, and the inputs queued behind it still run. The client aborts it through the Session's abort route with the receipt's `streamId`. Aborted before the receipt arrives, the request stays open and the abort follows the receipt: the call resolves with the receipt at once, as in core, and the cancellation is stored in the background. Without a receipt after 30 seconds, the request closes and the call rejects with the signal's reason. Pass one signal per call, as with `fetch`: the client cannot see when a Session's execution ends, so a signal reused across calls keeps one listener per call until it aborts, and then sends one abort per call.

```ts
const stop = new AbortController();
const receipt = await session.followUp("Draft the reply.", { signal: stop.signal });
stop.abort("Changed my mind"); // cancels receipt.streamId only
```

On every other method, such as `session.state.stream()`, aborting `signal` only cancels the HTTP request, and the method throws the abort reason. To stop all of a Session's work and drop its queue, call `session.abort()`; `abort()` on a Session state stream does the same.

## Client errors

A request can fail on the way, or the server can refuse it. The error tells you which.

A request that the server answers with a non-2xx status throws `BeavoryClientError`:

```ts
import { BeavoryClientError } from "@beavory/client";

try {
  await session.followUp("Continue.");
} catch (error) {
  if (BeavoryClientError.isInstance(error)) {
    console.error(error.status, error.remote?.code ?? error.code, error.message);
  } else {
    throw error; // a network failure or an abort
  }
}
```

- **`status`** is the HTTP status, **`remote`** the server's error object, and **`remote.code`** its error code, such as `SessionsNotSupported`. `code` is the client's own: `HttpError` for any non-2xx answer.
- **`message`** is the server's message for 4xx answers. For 5xx answers the server hides details, so it is `Runtime request failed`. A proxy's HTML error page leaves `remote` undefined and the message `HTTP request failed (<status>)`.
- **Network failures and aborts are not wrapped.** They throw what `fetch` throws, such as a `TypeError` or an `AbortError`.
- **A broken response throws `InvalidResponse`**: a body that is not JSON, a stream that is not `text/event-stream`, an event the client cannot read, or one SSE event larger than 64 Mi characters, which ends the stream.

What to do depends on the status:

| Status | Typical codes | What to do |
| --- | --- | --- |
| 400 | `InvalidRequest` | Fix the request. The message names the field. |
| 401 | `Unauthorized` | Refresh the token or log in again. |
| 403 | `Forbidden` | The server's policy denied it. Do not retry. |
| 404 | `NotFound`, `SessionsNotSupported` | The ID is wrong, belongs to another user, or the Agent has no Controller. |
| 409 | `ThreadNotSelected`, `SessionBusy`, `ThreadBusy` | The Session is not in a state for this. Read its state, then act. |
| 429 | `InputQueueFull` | Too much input is waiting. Wait for the queue to drain. |
| 502, 503 | `StorageUnavailable`, `Disposed`, a provider error outside a run | Storage, the server or a provider call made outside a run is unavailable. Retry later. A provider failure inside a run is a `failed` outcome, not an error status. |

The client never retries. After a failed request, read the state, the queue (`session.followUp.count()`) or the history before you send input again, so the same message is not queued twice. A request that succeeds can still carry a failed run: check `status` and `error` in the outcome or the state. The full mapping of codes to statuses is in [Errors](../../reference/errors.md#http-status-mapping).

## Store records

Records hold data that is not part of a conversation, such as feedback on an answer.

Records are JSON documents that an Agent with a Controller stores next to its conversations, in named collections called namespaces, for example notes or user preferences:

```ts
const record = await agent.records.append({ namespace: "notes", data: { topic: "RAG", pinned: true } });
const page = await agent.records.list({ namespace: "notes", limit: 20 });
const saved = await agent.records.get("notes", record.id);
```

The server serves only namespaces registered with a [`defineRecord`](../storage.md#records) definition (for example `new Controller({ records: [notes] })`): any other namespace answers 404, and `data` that does not match the schema answers 400 `InvalidData`. Records are append-only through the client, and the server's `scope` applies to them like to Sessions. See [`records`](../../reference/client.md#records).

## In this section

| Page | What it covers |
| --- | --- |
| [Agents and graphs](agents.md) | Run an Agent or a graph on the server, and stream it. |
| [Sessions](sessions.md) | Hold a conversation, reload it, reconnect to it and answer its questions. |

## Related

| Goal | Start here |
| --- | --- |
| Protect the routes the client calls | [Authentication](../server/auth.md) |
| Render streamed state | [Streaming](../agents/streaming.md) |
| Map an error code to its HTTP status | [Errors](../../reference/errors.md#http-status-mapping) |
| See the route each method calls | [HTTP API](../../reference/http-api.md) |

The [Client API reference](../../reference/client.md) lists every method, option and type.
