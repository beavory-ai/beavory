---
title: Client
description: Call a Tessar server from a browser or Node.js with @tessar/client, a typed HTTP and SSE client for agents, sessions, threads and graphs.
---

# Client

`@tessar/client` calls the routes of a [Tessar server](server/index.md) from a browser or Node.js. It gives you typed methods for Agents, Sessions, Threads and graphs, reads server-sent events (SSE) as `for await` loops, and returns plain JSON. It has no dependencies, so it does not bundle the runtime, the server or zod.

## Quickstart

Start a server first, for example the [standalone host](server/standalone.md) on its default address. Then install the client:

```sh
npm install @tessar/client
```

`src/client.ts` lists the Agents and runs one:

```ts
import { TessarClient } from "@tessar/client";

const client = new TessarClient({ baseURL: "http://127.0.0.1:4117" });

const agents = await client.listAgents();
console.log(agents.map((agent) => agent.id));

const result = await client.getAgent("assistant").generate("Say hello.");
console.log(result.status, result.output);
```

Build and run it with `npm run build && node dist/client.js`. It prints the Agent IDs, then `completed` and the Agent's messages.

- `baseURL` is the server origin plus any `prefix` the server uses, for example `https://example.com/tessar`. The client adds `/api`.
- `getAgent(id)` makes no request. It returns a handle whose methods do.

## When to use it

| You are | Use |
| --- | --- |
| Writing a web app, another service or a script that talks to a Tessar server | `@tessar/client` |
| Calling the server from a language other than TypeScript | The [HTTP API](../reference/http-api.md) and its OpenAPI document |
| Running the Agent in the same process | The [Agent](agents.md) or a [Session](sessions-and-threads.md) directly, no server |

## Authenticate requests

The client sends whatever credentials you give it. The server checks them; see [Authentication](server/auth.md).

```ts
const client = new TessarClient({
  baseURL: "https://example.com/tessar",
  headers: { Authorization: `Bearer ${process.env.TESSAR_TOKEN}` },
});
```

- Headers are copied when the client is created. To refresh a token, pass a `fetch` function that sets the header on each request, or create a new client.
- For cookies, pass `credentials: "include"`. A browser on another origin also needs the server to allow it through CORS; see [Extend the server with Fastify](server/extend-with-fastify.md#add-plugins).

## Stream an Agent run

`stream()` opens an SSE response and yields a state snapshot for each change:

```ts
const agent = client.getAgent("assistant");

const events = await agent.stream("Summarize the history of solid-state batteries.", { id: "summary-1" });
for await (const event of events) {
  console.log(event.payload.state.status);
}

// From anywhere that knows the stream ID:
await agent.abort("summary-1", { reason: "User stopped" });
```

- Each event holds the full state in `event.payload.state`: text, reasoning, tool calls, pending approvals and status. Render it as it is; there are no deltas to merge.
- Leaving the loop, or aborting a `signal` you passed, only stops viewing. The run goes on until you call `abort()`.
- Each `generate()` or `stream()` call starts a new Thread. To keep a conversation, use a Session.

## Hold a conversation

A Session keeps the conversation on the server. It works only for an Agent the server registered through a [Controller](server/index.md#add-sessions-with-a-controller); for any other Agent the server answers 404 `SessionsNotSupported`.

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

- **Open the stream first.** `followUp()` queues the input and returns a receipt, not the answer. The answer arrives as state on the stream.
- **The stream stays open between turns.** A `completed` status ends one turn, not the stream.
- **Create a Thread before the first input.** A new Thread is selected for you.
- **Stop work explicitly.** Closing the stream only stops viewing. `session.abort({ reason })` stops the running turn.

## Reload a conversation

Store the Agent, Session and Thread IDs. `sessions.get()` and `thread.get()` build handles without a request:

```ts
const session = client.getAgent(agentId).sessions.get(sessionId);
const state = await session.state.get();
const history = await session.thread.get(threadId).getHistory({ limit: 50 });
console.log(state.status, history.items.length, history.nextCursor);

const threads = await session.thread.list();
await session.thread.switch(threads.items[0]!.id);

const models = await session.model.list();
await session.model.switch(models[0]!.id);
```

Lists return a page, `{ items, nextCursor }`. Pass `nextCursor` back as `cursor` to read the next page. Threads can also be renamed, forked and deleted; see [ThreadClient](../reference/client.md#threadclient).

## Handle interruptions and errors

A run that waits for an approval shows it in the state. Answer it with `session.resume({ interruptId, value })`, or `agent.resume({ threadId, interruptId, value })` for a direct run. `session.recover({ streamId })` restarts work that was interrupted, for example by a server restart.

```ts
try {
  await session.resume({ interruptId, value: { approved: true } });
} catch (error) {
  if (TessarClientError.isInstance(error)) {
    console.error(error.status, error.remote?.code ?? error.code, error.message);
  } else {
    throw error; // a network failure or an abort
  }
}

const state = await session.state.get();
if (state.status === "failed") console.error(state.error);
```

- A non-2xx answer throws `TessarClientError`. `status` is the HTTP status, and `remote.code` is the server's error code, such as `SessionsNotSupported`.
- A request that succeeds can still report a failed run. Check `status` and `error` in the result or the state.
- The client never retries. After a failed request, read the state, queue or history before you send input again.

## Run a graph

`getGraph(id)` returns a handle for a [graph](graph.md) registered on the server:

```ts
const review = client.getGraph("review");

for await (const event of await review.stream({ text: "Refund order 42" })) {
  if (event.type === "run.start") console.log("run", event.runId);
  if (event.type === "graph.suspended") console.log(event.result.interrupts);
}

const runs = await review.runs.list({ status: "suspended" });
for (const run of runs.items) {
  const done = await review.runs.get(run.runId).resume({ [run.interrupts[0]!.id]: { ok: true } });
  console.log(done.status, done.state);
}
```

- `review.run(input)` waits for the whole run instead. A failed run resolves with `status: "failed"` and `error`.
- Leaving a graph stream does not cancel the run. Read it later with `review.runs.get(runId).info()`.

## Next steps

| Goal | Start here |
| --- | --- |
| Protect the routes the client calls | [Authentication](server/auth.md) |
| Render streamed state | [Streaming](streaming.md) |
| Store independent JSON records for an Agent | [`records`](../reference/client.md#records) |
| Map an error code to its HTTP status | [Errors](../reference/errors.md#http-status-mapping) |
| See the route each method calls | [HTTP API](../reference/http-api.md) |

The [Client API reference](../reference/client.md) lists every method, option and type.
