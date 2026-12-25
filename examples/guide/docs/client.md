---
title: Client
description: Call a Tessar server from a browser or Node.js with @tessar/client — run and stream Agents, hold conversations in Sessions, reconnect streams, answer interruptions, run graphs, handle errors and set up authentication and CORS.
---

# Client

`@tessar/client` calls the routes of a [Tessar server](server/index.md) from a browser or Node.js. It gives you typed methods for Agents, Sessions, Threads, records and graphs, reads server-sent events (SSE) as `for await` loops, and returns plain JSON. Its only peer dependency is `zod`, for `outputSchema`, and it imports nothing from zod at run time, so it adds little to a web bundle and never pulls in the runtime, the server or zod. It does not run Agents itself: every method is one HTTP request to a server you run.

## Quickstart

Start a server first, for example the [standalone host](server/standalone.md) on its default address with the `assistant` Agent from [Serve agents over HTTP](server/index.md#quickstart). Then install the client:

```sh
npm install @tessar/client zod
```

`src/client.ts` lists the Agents and asks one a question:

```ts
import { TessarClient } from "@tessar/client";

const client = new TessarClient({ baseURL: "http://127.0.0.1:4117" });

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

1. `new TessarClient()` checked `baseURL` and made no request.
2. `listAgents()` sent `GET /api/agents` and returned the descriptors: `id`, model, instructions, limits and `links`.
3. `getAgent("assistant")` built a handle without a request. Its `generate()` sent `POST /api/agents/assistant/generate` and waited for the whole run, tool calls included.
4. `result` is the run's outcome as JSON: `status`, `threadId`, `streamId`, `usage` and every message of the run in `messages`. The answer is the text of the last message.

## When to use the client

| You are | Use |
| --- | --- |
| Writing a web app, another service or a script that talks to a Tessar server | `@tessar/client` |
| Calling the server from a language other than TypeScript | The [HTTP API](../reference/http-api.md) and its OpenAPI document |
| Running the Agent in the same process | The [Agent](agents.md) or a [Session](sessions-and-threads.md) directly, no server |

## Connect to a server

```ts
import { TessarClient } from "@tessar/client";

const client = new TessarClient({ baseURL: "https://example.com/tessar" });
```

- **`baseURL` is the server origin plus any prefix** the server uses, without `/api`: the client adds `/api` itself. With the server mounted at `prefix: "/tessar"`, as above, `listAgents()` calls `https://example.com/tessar/api/agents`.
- **It must be an `http` or `https` URL** without a query, a fragment or credentials. Anything else throws `TessarClientError` with code `InvalidConfiguration` from the constructor.
- **Handles are free.** `getAgent(id)`, `getGraph(id)`, `sessions.get(id)` and `thread.get(id)` make no request; they build the URL for later calls. An ID that is empty, `.` or `..` throws `InvalidConfiguration` at once, and an ID the server does not know fails on the first request with 404.
- **One client per server** is enough. It holds no connection or state besides its options.

## Types from your server

When the client project can import the server's types, as in a monorepo or through a shared types package, register the server's `Tessar` once, for example in `src/tessar-client.d.ts`:

```ts
import type tessar from "../../server/src/index.js";

declare module "@tessar/client" {
  interface Register { tessar: typeof tessar }
}
```

The import is type-only, so nothing from the server, core or zod reaches the client bundle. Every handle is then typed from what the server registers:

- **`getAgent(id)` and `getGraph(id)` take only registered ids.** Any other literal id is a compile error. An id typed only as `string`, such as one from `listAgents()`, gives a handle typed for any registered Agent or graph. With several registered Agents, such a handle's `resume` takes only an interrupt narrowed by `definitionId` first, because its answer type depends on the interruption.
- **`context` takes the `contextSchema` input** of the Agent or graph. It is required for new input, a `followUp()` or a new graph run when the schema has a required key.
- **Interrupts narrow by `definitionId`.** An outcome's or state's `interrupt` has the `payload` and `response` of its tool or interruption, and a `resume` answer's `value` must match the input of that interruption's `responseSchema`. Graph answers work the same way.
- **State and outcomes carry the server's types as JSON.** `state.tools` narrows `progress` and `output` by `toolName`, a graph run's input and outcome `state` follow its state schema, and its `interrupts` narrow by `definitionId`. Dates are ISO strings, as they arrive over HTTP.
- **`output` follows the call's `outputSchema`,** as in core: a completed call's `output` is the schema's output, `JsonValue | null` without one.

Without a `Register`, or with a `Tessar` that registers no Agents and no graphs, every type is plain JSON and any id compiles. A `Tessar` with Agents but no graphs (or the reverse) rejects every literal graph (or Agent) id, as the server does. An Agent whose id is only typed as a `string`, such as one made from a generated id, accepts every id. A client in a project that cannot import the server's types stays untyped.

## Authenticate requests

The client sends whatever credentials you give it; the server checks them. See [Authentication](server/auth.md) for the server side.

```ts
import { TessarClient } from "@tessar/client";

const client = new TessarClient({
  baseURL: "https://example.com/tessar",
  headers: { Authorization: `Bearer ${process.env.TESSAR_TOKEN}` },
});
```

The `headers` are copied when the client is created, so they suit a token that does not change, such as a service's API key. For tokens that expire, pass a `fetch` function that sets the current token on each request:

```ts
import { TessarClient } from "@tessar/client";
import { getAccessToken } from "./auth.js";

const client = new TessarClient({
  baseURL: "https://example.com/tessar",
  fetch: async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${await getAccessToken()}`);
    return fetch(input, { ...init, headers });
  },
});
```

`getAccessToken()` is yours: it returns a cached token and refreshes it before it expires. A stream reads the token once, when it opens; the server does not check it again while the stream stays open.

For cookie-based sessions, such as [Better Auth](server/auth.md#choose-a-provider), pass `credentials: "include"` instead. The browser then sends its cookies with every request, including to another origin if the server allows it.

## Allow browser origins (CORS)

A browser app served from one origin, such as `https://app.example.com`, may call a server on another, such as `https://api.example.com`, only if the server allows it through CORS. Tessar has no CORS option; you add it with the host's usual tools:

- **Standalone host:** register `@fastify/cors` in `server.configure`; see [Extend the server with Fastify](server/extend-with-fastify.md#allow-browsers-on-other-origins-cors).
- **Adapters:** add the framework's CORS middleware before `init()`; see [Fastify](server/fastify.md#allow-browsers-on-other-origins), [Express](server/express.md#allow-browsers-on-other-origins) and [Hono](server/hono.md#allow-browsers-on-other-origins).

Whatever the host, the server must:

- **allow your app's origin**, by name when the browser sends cookies (`credentials: "include"`), because browsers refuse `*` with credentials;
- **allow the `content-type` and `authorization` headers.** The client sends `content-type: application/json` on every write, which the server requires, so every write makes the browser send a preflight `OPTIONS` request first;
- **answer that preflight.** Tessar has no route for `OPTIONS`, so the CORS middleware must answer it.
- **expose the `tessar-stream-id` and `tessar-thread-id` headers** (`Access-Control-Expose-Headers`, the `exposedHeaders` option of most CORS middleware), or a stream's `id` and `threadId` are `null` in the browser and aborting its `signal` cannot reach a `resume` run. A graph stream does not need `tessar-run-id` exposed: the client sends the run's id itself.

Streams use `fetch`, not `EventSource`, so the same rules and headers apply to them.

## Run an Agent

`generate()` waits for the whole run and returns its outcome; `stream()` returns its progress as it happens. Both start a new Thread each time, so each call is a one-off question; use a [Session](#hold-a-conversation) to keep a conversation. Both take execution options:

```ts
const agent = client.getAgent("assistant");

const result = await agent.generate("Where is order 42?", {
  id: "order-42-check",
  model: "gpt-5-mini",
  limits: { maxModelAttempts: 4 },
  context: { requestId: "req-981" },
});
console.log(result.status, result.threadId);
```

- **`id`** names the run, so you can abort it or send it a signal from elsewhere. Without it, the server generates one; with a `signal`, the client generates one, so it can abort the run before the server answers.
- **`model`** picks another model, by ID on the Agent's provider or as `{ providerId, modelId }`. `modelOptions` passes provider options for this run.
- **`limits`** caps what this run may do; see [execution limits](executions.md).
- **`outputSchema`** takes a Zod schema, as in core: the answer is JSON that matches it, returned parsed and typed as `output`; see [Structured output: over HTTP and the client](structured-output.md#over-http-and-the-client).
- **`context`** is JSON that every plugin hook receives with the run, such as a request ID. The model never sees it. With [types from your server](#types-from-your-server), it takes the Agent's `contextSchema` input and is required when that schema has a required key.
- **`scope`** files the run's Thread under extra scope fields. With [`server.auth`](server/auth.md#keep-each-users-data-apart), the server adds the user's own scope.

The outcome's `status` is `completed` for a normal answer. It can also be `stopped` when a limit or a hook ended the run, `cancelled` when it was aborted, `suspended` when a tool waits for an answer, `failed` when the run failed, for example because the model provider is down, or `interrupted` when a tool's outcome is unknown. A failed run still resolves: check `status`, and read `error.source`, `error.code` and `error.details` (the server replaces `error.message` with a generic one). `generate()` throws a [`TessarClientError`](#handle-errors) only when nothing ran, such as an invalid request or unavailable storage.

`agent.info()` returns the Agent's descriptor, with `contextJsonSchema`, the JSON Schema of the `context` it takes (`null` without a `contextSchema`). `agent.listTools()` returns its tools with their JSON Schemas, for example to show them in a UI: `inputJsonSchema` and `responseJsonSchema` always, and `outputJsonSchema`, `progressJsonSchema`, `contextJsonSchema` and `payloadJsonSchema` when the tool declares them.

## Stream an Agent run

`stream()` opens an SSE response and yields a state snapshot for each change:

```ts
const agent = client.getAgent("assistant");

const events = await agent.stream("Summarize the history of solid-state batteries.", { id: "summary-1" });
console.log(events.id, events.threadId); // "summary-1" and the new Thread's ID, before any event
for await (const event of events) {
  const { status, currentMessage } = event.payload.state;
  const draft = currentMessage?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("") ?? "";
  console.log(status, draft.length);
}

// Stop it through the stream, or from anywhere that knows the stream ID:
await events.abort("User stopped");
await agent.abort("summary-1", { reason: "User stopped" });
```

- **Each event holds the full state** in `event.payload.state`: `status`, the committed `messages`, the `currentMessage` being written, `tools` with their progress, the pending `interrupt` and the `error`. Render it as it is; there are no deltas to merge. If your code reads slowly, the server skips snapshots in between and sends the latest, so you never fall behind.
- **The stream knows its ids at once.** `events.id` and `events.threadId` come from the response's `tessar-stream-id` and `tessar-thread-id` headers, sent before the first event. Each event also carries them as `event.streamId` and `event.threadId`. You need `threadId` to resume a paused direct run.
- **The stream ends after the run's last snapshot**, with `status` `completed`, `stopped`, `cancelled`, `suspended`, `failed` or `interrupted`. A failed run's last snapshot carries `error`.
- **Leaving the loop only stops viewing.** The run goes on until it ends or you abort it. **Aborting a `signal` you passed aborts the run**, as in core: see [Cancel runs](#cancel-runs).
- **One loop per stream.** Iterating the same stream twice throws `ConsumerAlreadyAttached`.

To add information to a running execution, send it a signal. It becomes a user message the model sees before its next request:

```ts
await agent.sendSignal({ streamId: "summary-1", content: "Focus on the last ten years." });
```

## Hold a conversation

A Session keeps the conversation on the server: its Threads, its history and a queue of input. It works only for an Agent the server registered through a [Controller](server/index.md#add-sessions-with-a-controller); the Agent's descriptor then has `links.sessions`. For any other Agent the server answers 404 `SessionsNotSupported`.

```ts
const agent = client.getAgent("assistant");

const session = await agent.sessions.create();
await session.thread.create({ title: "Research" });

const stop = new AbortController();
const events = await session.state.stream({ signal: stop.signal });
const receiving = (async () => {
  try {
    for await (const event of events) console.log(event.payload.state.status);
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  }
})();

await session.followUp("Research solid-state batteries.");

// When the view closes:
stop.abort();
await receiving;
```

It prints `idle` for the current state, then `running` for each change of the turn, then `completed`, and keeps waiting for the next turn.

- **Open the stream first.** `followUp()` queues the input and returns a receipt, `{ streamId, threadId }`, not the answer. The stream id is reserved when the input is queued, so `session.thread.get(threadId).getStream(streamId)` reads that run once it has started. The answer arrives as state on the stream; a stream opened later starts from the current state and misses nothing it needs, but shows no progress until it opens.
- **The stream stays open between turns.** A `completed` status ends one turn, not the stream. Each `followUp()` starts a new turn, or waits in the queue if one is running; `state.queuedInputs` counts the waiting ones.
- **Create a Thread before the first input.** A new Session has no Thread, and `followUp()` then fails with 409 `ThreadNotSelected`. `thread.create()` selects the new Thread for you. Pass `threadId` to `sessions.create()` to start on an existing one instead.
- **Pass call options per turn.** `followUp(input, { model, modelOptions, context, limits, outputSchema })` applies them to that turn only, as in core; the Session owns the stream id and scope.
- **Signal the selected Thread.** `session.sendSignal({ content })` adds a user message the model sees before its next request, or starts a turn when the Thread is idle.
- **Stop work explicitly.** Closing the stream only stops viewing. `session.abort({ reason })` stops the running turn. `session.dispose()` releases the server's handle; the Session stays stored and reopens on its next request.

`sessions.create()` also takes an `id`, `metadata` and a `model`, and `agent.sessions.list()` pages through the Sessions you may see.

## Reconnect a stream

Connections drop: a laptop sleeps, a phone changes networks, a proxy closes a stream that was silent too long, a server restarts. The client does not reconnect for you, and how you recover depends on the stream.

**A Session's state stream** is the one built for reconnecting. Each new stream starts with the current state, and every snapshot is complete, so opening it again is all you need:

```ts
import { TessarClientError, type SessionClient, type State } from "@tessar/client";

const RECONNECT_DELAY_MS = 1000;
const SERVER_ERROR = 500;

async function watch(session: SessionClient, render: (state: State) => void, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      for await (const event of await session.state.stream({ signal })) render(event.payload.state);
    } catch (error) {
      if (signal.aborted) return;
      // 401, 403 or 404 will fail again: let the caller handle them.
      if (TessarClientError.isInstance(error) && error.status !== undefined && error.status < SERVER_ERROR) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS));
  }
}
```

- **Nothing is replayed, and nothing needs to be.** The first snapshot after reconnecting shows the whole conversation, including a turn that finished while you were away.
- **Reconnecting never sends input again.** Input you queued before the drop is already on the server. If a `followUp()` itself failed with a network error, read `session.state.get()` or the history before you send it again: the server may have received it.
- **The stream also ends normally** when the server shuts down or a client disposes the Session. The loop above reconnects in that case too; the next request reopens the Session from storage.
- **Wait between attempts**, and back off longer after repeated failures, so a server that is down is not flooded with requests.

**A direct run's stream**, from `agent.stream()`, cannot be reattached; the server has no route to watch a run that a Session does not own. The run itself goes on after the drop. If the conversation matters, run it in a Session. If you only need to stop it, call `agent.abort(streamId)`.

**A graph stream** cannot be reattached either, but the run is stored: read it with `getGraph(id).runs.get(runId).info()`, using the stream's `runId`.

## Reload a conversation

Store the Agent, Session and Thread IDs, for example in the URL of your page. `sessions.get()` and `thread.get()` build handles without a request:

```ts
const session = client.getAgent(agentId).sessions.get(sessionId);
const state = await session.state.get();
const history = await session.thread.get(threadId).getHistory({ limit: 50 });
console.log(state.status, history.items.length, history.nextCursor);
```

- **`state.get()`** returns the same state a stream sends: enough to render the current conversation.
- **`getHistory()`** pages through the Thread's messages, oldest first. Lists return `{ items, nextCursor }`; pass `nextCursor` back as `cursor` to read the next page, until it is `null`. `limit` is 1 to 200.
- A Thread also lists its checkpoints, streams, turns, model attempts, tool executions and interrupts, for an audit view or a debugger; see [ThreadClient](../reference/client.md#threadclient).

## Manage Threads and models

A Session has one selected Thread at a time; input goes to it.

```ts
const threads = await session.thread.list();
await session.thread.switch(threads.items[0]!.id);
await session.thread.rename("Battery research", { threadId: threads.items[0]!.id });

const branch = await session.thread.fork({ threadId: threads.items[0]!.id });
await session.thread.switch(branch.id);

const models = await session.model.list();
await session.model.switch(models[0]!.id, { modelOptions: { temperature: 0.2 } });
```

- **`fork()`** copies a Thread, at its latest point or at an earlier checkpoint or message, into a new one, to try another direction without losing the original.
- **`delete()`** marks a Thread deleted; **`purge()`** removes one that is already deleted for good.
- **`model.list()`** returns the models the Session may switch to, and **`model.switch(model, { modelOptions })`** selects one for the Session: an id from the list, a model ID on the current provider, or a `{ providerId, modelId }` reference. `modelOptions` apply over the model's defaults. `model.setEffort(level)` sets the reasoning effort when the model supports it.

Creating, switching or renaming a Thread while a turn runs fails with 409 `SessionBusy` or `ThreadBusy`; wait for the turn to end, or abort it first. A model switch during a turn is accepted.

## Answer interruptions and recover work

A tool can pause a run to ask a person, for example to approve a refund. The run's status becomes `suspended`, and `state.interrupt` holds the question: its `id`, `payload` and the `responseJsonSchema` the answer must match. Answer it with `resume()`:

```ts
const state = await session.state.get();
if (state.status === "suspended" && state.interrupt) {
  await session.resume({ interrupt: state.interrupt, value: { approved: true } });
}
```

`resume()` returns a receipt; the rest of the turn arrives on the state stream. A direct run is answered like in core, through `generate()` or `stream()` with a `resume` input; the outcome's `interrupt` carries the `threadId` it needs:

```ts
const outcome = await agent.generate("Refund order 42.");
if (outcome.status === "suspended" && outcome.interrupt) {
  const done = await agent.generate({ resume: { interrupt: outcome.interrupt, value: { approved: true } } });
  console.log(done.status);
}
```

`stream({ resume })` returns a new state stream instead, and `generate({ recover: { threadId, streamId } })` or `stream({ recover })` continues or retries a direct run of an Agent the server registered through a Controller.

`session.recover({ streamId })` continues a turn that was cut off, for example by a server restart, and retries one that ended `failed`, for a Retry button, as long as it is still the Thread's latest work; otherwise it fails with 409 `InvalidTransition`, or 409 `AlreadyTerminal` for a turn that completed, stopped or was cancelled. It takes `{ streamId }` and the same call options as `followUp()`, so `{ limits: { maxModelAttempts: 8 } }` can raise a limit the failed turn hit; it returns a receipt and never happens by itself. See [Retry a failed execution](executions.md#retry-a-failed-execution) and [Recover after a crash](state-and-checkpoints.md#recover-after-a-crash).

## Handle errors

A request that the server answers with a non-2xx status throws `TessarClientError`:

```ts
import { TessarClientError } from "@tessar/client";

try {
  await session.followUp("Continue.");
} catch (error) {
  if (TessarClientError.isInstance(error)) {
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

The client never retries. After a failed request, read the state, the queue (`session.queue.count()`) or the history before you send input again, so the same message is not queued twice. A request that succeeds can still carry a failed run: check `status` and `error` in the outcome or the state. The full mapping of codes to statuses is in [Errors](../reference/errors.md#http-status-mapping).

## Cancel runs

Every method takes a `signal`. On `agent.generate()` and `agent.stream()` it means what it means in core: aborting it cancels the run.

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

- **The client aborts the run on the server**, through `POST /streams/:streamId/abort`, with the reason when it is a string. For new input it gives the run an `id` itself, unless you passed one, so this works even before the server answers. A `recover` aborts its target stream, and a `resume` the interrupt's stream: pass the whole `interrupt` from the outcome or state, which carries its `streamId`.
- **Then the call ends like a cancelled run in core.** The request stays open: `generate()` resolves with the outcome, status `cancelled` and your reason (or `completed` if the run finished first), and a stream yields the cancelled state and ends. A `stream()` aborted before its response still opens and ends that way.
- **When no abort can be sent, the request closes instead** and the call rejects with the signal's reason. That happens for a `generate()` resume given only `{ id, threadId }`, which has no stream id before its response, and when the server refuses the abort, for example with 403 or because the run already ended. While the server has not received the run's request yet, the abort route answers 404 (409 for a `recover` of a failed run) and the client retries it, for up to 30 seconds. A `resume` aborted before its request reaches the server also rejects with the reason: the abort cancels the suspended run first, so the resume has nothing left to answer. So does a `recover` of an execution that was cut off.
- **Once the call has answered `suspended`, its `signal` does nothing**, as in core. Cancel the question with `agent.abort(streamId)`. An abort sent just before that answer arrives can still cancel the question, because the server gets it as an `abort()`.

Leaving a `for await` loop without aborting only closes the stream, and the run goes on.

A Session call's `signal` works as in core, on `followUp()`, `resume()` and `recover()`. Aborting it, during the call or after it returned, cancels only that call's execution: a queued input is dropped, a running one is cancelled, and the inputs queued behind it still run. The client aborts it through the Session's abort route with the receipt's `streamId`. Aborted before the receipt arrives, the request stays open and the abort follows the receipt: the call resolves with the receipt at once, as in core, and the cancellation is stored in the background. Without a receipt after 30 seconds, the request closes and the call rejects with the signal's reason. Pass one signal per call, as with `fetch`: the client cannot see when a Session's execution ends, so a signal reused across calls keeps one listener per call until it aborts, and then sends one abort per call.

```ts
const stop = new AbortController();
const receipt = await session.followUp("Draft the reply.", { signal: stop.signal });
stop.abort("Changed my mind"); // cancels receipt.streamId only
```

On every other method, such as `session.state.stream()`, aborting `signal` only cancels the HTTP request, and the method throws the abort reason. To stop all of a Session's work and drop its queue, call `session.abort()`; `abort()` on a Session state stream does the same.

## Store JSON records

Records are JSON documents that an Agent with a Controller stores next to its conversations, in named collections called namespaces, for example notes or user preferences:

```ts
const record = await agent.records.append({ namespace: "notes", data: { topic: "RAG", pinned: true } });
const page = await agent.records.list({ namespace: "notes", limit: 20 });
const saved = await agent.records.get("notes", record.id);
```

The server serves only namespaces registered with a [`defineRecord`](state-and-checkpoints.md#store-independent-records) definition (for example `new Controller({ records: [notes] })`): any other namespace answers 404, and `data` that does not match the schema answers 400 `InvalidData`. Records are append-only through the client, and the server's `scope` applies to them like to Sessions. See [`records`](../reference/client.md#records).

## Run a graph

`getGraph(id)` returns a handle for a [graph](graph.md) registered on the server:

```ts
const review = client.getGraph("review");

const run = await review.run({ text: "Refund order 42" });
console.log(run.status, run.runId);

const events = await review.stream({ text: "Refund order 43" });
console.log("run", events.runId);
for await (const event of events) {
  if (event.type === "node.end") console.log("finished", event.node);
  if (event.type === "graph.suspended") console.log(event.outcome.interrupts);
}

const runs = await review.runs.list({ status: "suspended" });
for (const waiting of runs.items) {
  const answers = [{ interrupt: waiting.interrupts[0]!, value: { ok: true } }];
  const done = await review.run({ resume: { runId: waiting.runId, answers } });
  console.log(done.status, done.state);
}
```

- **The same two methods as `Graph`.** `run()` and `stream()` take the run's input, `{ resume: { runId, answers } }` to continue a suspended run, or `{ recover: { runId } }` to retry a failed run, as an Agent recover retries a failed execution, or continue a run whose process crashed once its lease expired (409 `GraphRunConflict` while the lease is live, or for a run that completed, stopped or was cancelled). As in core, a recover with any other key beside it rejects with `InvalidConfiguration` before any request. Each answer is `{ interrupt, value }`: pass the run's interrupt as is; only its `id` is sent. Answering a run that is not suspended fails with 409 `GraphRunConflict`.
- **`run()`** waits until the run completes, stops, fails, suspends or is cancelled, and resolves with its outcome (`graphId`, `runId`, `status`, `reason`, `state`, `interrupts`, `error`, `startedAt`, `endedAt`), whose `status` and `reason` mean what they mean on an Agent outcome. A stopped, failed or cancelled run resolves; it does not throw.
- **Options are the graph's call options.** `{ runId }` names a new run, so it is retried safely: a retry with the same id fails with 409 `GraphRunConflict`, and `runs.get(runId).info()` reads the run the first request started. `{ maxSteps }` sets the step limit, `{ context }` the context the graph's `contextSchema` parses, and `{ scope }` the run's scope. A resume or recover names its run in `resume.runId` or `recover.runId` and takes no `runId` option.
- **`stream()`** yields every event in order: `graph.started`, then `step.start`, `node.progress`, `node.end` and `step.end` for each step, then `graph.suspended` or `graph.end`. Both carry the run's `outcome`; `graph.end` covers completed, stopped, failed and cancelled runs. No event is skipped. The stream's `runId` comes from the response's `tessar-run-id` header, before the first event.
- **Aborting `signal` cancels the run.** The client calls the run's abort route, then `run()` resolves with the `cancelled` outcome and a stream ends with its cancelled `graph.end`, as in core. For a new run without a `runId`, the client generates one with `crypto.randomUUID()` and sends it, so it can abort the run before the server answers. A signal aborted before the request reaches the server's runtime is retried, so the run is still cancelled. A `resume`, or a `recover` of a crashed run, aborted that early cancels the stored run first and rejects with the signal's reason, as an Agent resume does.
- **Leaving a graph stream does not cancel the run.** Read it later with `runs.get(runId).info()` and its steps with `runs.get(runId).steps()`.
- **`runs.get(runId).abort({ reason })`** stops a running run: its nodes see `ctx.signal` abort, and the call resolves once the run is stored as `cancelled`. It cancels a suspended run too, and one whose process crashed once its lease expired, as an Agent abort cancels a stored execution. A run that already ended fails with 409 `GraphRunConflict`, as an ended Agent execution answers 409.

`client.listGraphs()` and `review.info()` describe the graphs, including their input schema and a Mermaid diagram.

## Choose a call

| You want | Call | Why |
| --- | --- | --- |
| One answer, no UI updates | `agent.generate()` | One request, one JSON result |
| One answer, shown as it is written | `agent.stream()` | Snapshots while the run goes on |
| A conversation that continues | `sessions.create()`, `state.stream()`, `followUp()` | The server keeps history and queues input; the stream survives reconnects |
| A multi-step workflow with stored runs | `getGraph().run()` or `.stream()` | Runs are stored and can wait for a person |

## Related

| Goal | Start here |
| --- | --- |
| Protect the routes the client calls | [Authentication](server/auth.md) |
| Render streamed state | [Streaming](streaming.md) |
| Map an error code to its HTTP status | [Errors](../reference/errors.md#http-status-mapping) |
| See the route each method calls | [HTTP API](../reference/http-api.md) |

The [Client API reference](../reference/client.md) lists every method, option and type.
