---
title: Client
description: Use @tessar/client for typed HTTP and SSE access to agents, sessions and threads from a browser or Node.js.
---

# Client

Goal: run an Agent and hold a conversation against a Tessar server without bundling the runtime.

Prerequisites: a running server from [Serve agents over HTTP](server/index.md). Read [Streaming](streaming.md) and [Sessions and threads](sessions-and-threads.md) first if the terms are new.

## 1. Install and connect

```sh
npm install @tessar/client
```

The package has no runtime or peer dependencies. It does not install core, server or zod.

```ts
import { TessarClient, TessarClientError } from "@tessar/client";

const client = new TessarClient({
  baseURL: "http://localhost:4117", // include the integration prefix if configured
  headers: { Authorization: "Bearer ..." },
});
```

Your application supplies authentication. Use `credentials: "include"` for cookies. For another browser origin, the server must allow the origin, headers and credentials through CORS; see [Custom routes and Fastify](server/custom-routes.md#2-configure-fastify). Headers are read when the client is created, so build a new client or pass a `fetch` override to refresh tokens.

## 2. Run an Agent directly

```ts
const agents = await client.listAgents();
const agent = client.getAgent(agents[0]!.id);
const stop = new AbortController();

for await (const event of await agent.stream("Summarize this topic", { signal: stop.signal })) {
  console.log(event.payload.state);
}
```

Each event carries a full `payload.state`, so you can render it directly. Each direct call starts a new Thread. `agent.generate(input)` returns one finished result instead.

## 3. Hold a conversation

`agent.sessions` works when the server registered the Agent through a Controller. Its descriptor then has `links.sessions`; otherwise the server answers 404 `SessionsNotSupported`.

```ts
const agent = client.getAgent("assistant");
const session = await agent.sessions.create();
await session.thread.create({ title: "Research" });

const stop = new AbortController();
const events = await session.state.stream({ signal: stop.signal });
const receiving = (async () => {
  try {
    for await (const event of events) console.log(event.payload.state);
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  }
})();

await session.followUp("Research this topic");

// When the view closes:
stop.abort();
await receiving;
```

Open observation before submitting input. `followUp` returns a queue receipt, not the answer. Text, reasoning, tools, pending approvals and status all arrive in `event.payload.state`. A Session stream stays open between turns, so do not treat an earlier terminal snapshot as the end of a new message.

Closing the stream only stops viewing. Stop work with `await session.abort({ reason: "User stopped" })`, or `agent.abort(streamId, { reason })` for a direct execution.

## 4. Reload, threads and models

Store the Agent, Session and Thread IDs. Getters build handles without a request:

```ts
const session = client.getAgent(agentId).sessions.get(sessionId);
const state = await session.state.get();
const thread = session.thread.get(threadId);
const history = await thread.getHistory({ limit: 50 });
const models = await session.model.list();

await session.model.switch(models[0]!.id);
await session.thread.switch(threadId);
await session.thread.rename("New title", { threadId });
const fork = await session.thread.fork({ threadId });
```

Pages return `{ items, nextCursor }`; pass `nextCursor` back as `cursor`. Records are independent JSON data:

```ts
const record = await agent.records.append({ namespace: "notes", data: { topic: "RAG" } });
const page = await agent.records.list({ namespace: "notes", limit: 20 });
const saved = await agent.records.get("notes", record.id);
```

## 5. Handle interruptions and errors

Answer a pending interruption with `session.resume({ interruptId, value })`. Restart interrupted work with `session.recover({ streamId })`. For a direct Agent, use `agent.resume({ threadId, interruptId, value })`.

```ts
try {
  await session.followUp("Continue");
} catch (error) {
  if (TessarClientError.isInstance(error)) {
    console.error(error.status, error.remote?.code ?? error.code, error.message);
  } else {
    throw error; // native network or abort failure
  }
}
```

A successful request can still report a failed run: check `state.status` and `state.error`. The client never retries or replays input, so after a failed mutation inspect state, queue or history before resending.
The client closes the stream with `InvalidResponse` if buffered lines for one SSE event, including an incomplete line, exceed 64 Mi characters.

## 6. Run a graph

`getGraph(id)` returns a local handle for a graph registered on the server:

```ts
const review = client.getGraph("review");
const run = await review.run({ text: "Refund order 42" });
if (run.status === "suspended") {
  const done = await review.runs.get(run.runId).resume({ [run.interrupts[0]!.id]: { ok: true } });
  console.log(done.status, done.state);
}
for await (const event of await review.stream({ text: "Another ticket" })) console.log(event.type);
```

A failed run resolves with `status: "failed"` and `error`. Leaving a graph stream does not cancel the run: read it later with `review.runs.get(runId).info()`.
If a graph SSE event has missing or invalid required fields, iteration throws a `TessarClientError` with code `InvalidResponse`.

## Check it works

Run the Session snippet against your server. You should see state snapshots print, ending with a completed status and the assistant text in `payload.state`.

## Next steps

- [Authenticate server requests](server/auth.md) to protect the routes this client calls.
- The [client package README](../../../packages/client/README.md) lists every resource method.
