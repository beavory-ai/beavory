---
title: Agents and graphs
description: "Run an Agent or a graph on the server, and stream it."
---
# Agents and graphs

Use these calls for one-off questions. Each one starts a new conversation.

## Run an Agent

`generate()` waits for the whole run and returns its outcome; `stream()` returns its progress as it happens. Both start a new Thread each time, so each call is a one-off question; use a [Session](sessions.md#hold-a-conversation) to keep a conversation. Both take execution options:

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

- **`id`** names the run, so you can abort it or send it a signal from elsewhere. Without it, the server generates one.
- **`model`** picks another model, by ID on the Agent's provider or as `{ providerId, modelId }`. `modelOptions` passes provider options for this run.
- **`limits`** caps what this run may do; see [Limits](../agents/index.md#limits).
- **`disabledTools`** turns tools off for this run; see [Turn tools off for one run](../agents/tools.md#turn-tools-off-for-one-run).
- **`outputSchema`** takes a Zod schema, as in core: the answer is JSON that matches it, returned parsed and typed as `output`; see [Structured output: over HTTP and the client](../agents/structured-output.md#over-http-and-the-client).
- **`context`** is JSON that every plugin hook receives with the run, such as a request ID. The model never sees it. With [types from your server](index.md#types-from-your-server), it takes the Agent's `contextSchema` input and is required when that schema has a required key.
- **`scope`** files the run's Thread under extra scope fields. With [`server.auth`](../server/auth.md#keep-each-users-data-apart), the server adds the user's own scope.

The outcome's `status` is `completed` for a normal answer. It can also be `stopped` when a limit or a hook ended the run, `cancelled` when it was aborted, `suspended` when a tool waits for an answer, `failed` when the run failed, for example because the model provider is down, or `interrupted` when a tool's outcome is unknown. A failed run still resolves: check `status`, and read `error.message`, `error.source`, `error.code` and `error.details`. `generate()` throws a [`BeavoryClientError`](index.md#client-errors) only when nothing ran, such as an invalid request or unavailable storage.

`agent.info()` returns the Agent's descriptor, with `contextJsonSchema`, the JSON Schema of the `context` it takes (`null` without a `contextSchema`). `agent.listTools()` returns its tools with their JSON Schemas, for example to show them in a UI: `inputJsonSchema` and `responseJsonSchema` always, and `outputJsonSchema`, `progressJsonSchema`, `contextJsonSchema` and `payloadJsonSchema` when the tool declares them.

`agent.plugins.list()` returns the plugins of the Agent's Controller, with the tools each adds and the events it hooks into. `agent.plugins.detach(id)` takes one off for everyone who uses the Agent and `agent.plugins.attach(id)` puts it back, when the server [allows it](../server/auth.md#who-may-turn-plugins-off).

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
- **The stream knows its ids at once.** `events.id` and `events.threadId` come from the response's `beavory-stream-id` and `beavory-thread-id` headers, sent before the first event. Each event also carries them as `event.streamId` and `event.threadId`. You need `threadId` to resume a paused direct run.
- **The stream ends after the run's last snapshot**, with `status` `completed`, `stopped`, `cancelled`, `suspended`, `failed` or `interrupted`. A failed run's last snapshot carries `error`.
- **Leaving the loop only stops viewing.** The run goes on until it ends or you abort it. **Aborting a `signal` you passed aborts the run**, as in core: see [Cancel runs](index.md#cancel-runs).
- **One loop per stream.** Iterating the same stream twice throws `ConsumerAlreadyAttached`.

To add information to a running execution, send it a signal. It becomes a user message the model sees before its next request:

```ts
await agent.sendSignal({ streamId: "summary-1", content: "Focus on the last ten years." });
```

## Run graphs

Graphs registered on the server can be run from the client too.

`getGraph(id)` returns a handle for a [graph](../graph/index.md) registered on the server:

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
- **`stream()`** yields every event in order: `graph.started`, then `step.start`, `node.progress`, `node.agent`, `node.end` and `step.end` for each step, then `graph.suspended` or `graph.end`. Both carry the run's `outcome`; `graph.end` covers completed, stopped, failed and cancelled runs. No event is skipped. The stream's `runId` comes from the response's `beavory-run-id` header, before the first event.
- **Aborting `signal` cancels what the call runs**, as for an Agent ([Cancel runs](index.md#cancel-runs)): `run()` resolves with the `cancelled` outcome and a stream ends with its cancelled `graph.end`. A run that suspended keeps its questions, and a `resume` or `recover` aborted before it starts rejects with the signal's reason and leaves the run as it was. Cancel a suspended run with `runs.get(runId).abort()`.
- **Leaving a graph stream does not cancel the run.** Read it later with `runs.get(runId).info()` its steps with `runs.get(runId).steps()` and what its Agents did with `runs.get(runId).agents()`.
- **`runs.get(runId).abort({ reason })`** stops a running run: its nodes see `ctx.signal` abort, and the call resolves once the run is stored as `cancelled`. It cancels a suspended run too, and one whose process crashed once its lease expired, as an Agent abort cancels a stored execution. A run that already ended fails with 409 `GraphRunConflict`, as an ended Agent execution answers 409.

`client.listGraphs()` and `review.info()` describe the graphs, including their input schema and a Mermaid diagram.
