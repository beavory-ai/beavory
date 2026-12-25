---
title: Run Agents
description: "Ask an Agent once, or stream its run."
---

# Run Agents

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
- **`limits`** caps what this run may do; see [Limits](../agents/limits.md).
- **`outputSchema`** takes a Zod schema, as in core: the answer is JSON that matches it, returned parsed and typed as `output`; see [Structured output: over HTTP and the client](../agents/structured-output.md#over-http-and-the-client).
- **`context`** is JSON that every plugin hook receives with the run, such as a request ID. The model never sees it. With [types from your server](types.md#import-the-servers-type), it takes the Agent's `contextSchema` input and is required when that schema has a required key.
- **`scope`** files the run's Thread under extra scope fields. With [`server.auth`](../server/auth.md#keep-each-users-data-apart), the server adds the user's own scope.

The outcome's `status` is `completed` for a normal answer. It can also be `stopped` when a limit or a hook ended the run, `cancelled` when it was aborted, `suspended` when a tool waits for an answer, `failed` when the run failed, for example because the model provider is down, or `interrupted` when a tool's outcome is unknown. A failed run still resolves: check `status`, and read `error.source`, `error.code` and `error.details` (the server replaces `error.message` with a generic one). `generate()` throws a [`BeavoryClientError`](errors.md#handle-errors) only when nothing ran, such as an invalid request or unavailable storage.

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
- **The stream knows its ids at once.** `events.id` and `events.threadId` come from the response's `beavory-stream-id` and `beavory-thread-id` headers, sent before the first event. Each event also carries them as `event.streamId` and `event.threadId`. You need `threadId` to resume a paused direct run.
- **The stream ends after the run's last snapshot**, with `status` `completed`, `stopped`, `cancelled`, `suspended`, `failed` or `interrupted`. A failed run's last snapshot carries `error`.
- **Leaving the loop only stops viewing.** The run goes on until it ends or you abort it. **Aborting a `signal` you passed aborts the run**, as in core: see [Cancel runs](cancel.md#stop-a-run).
- **One loop per stream.** Iterating the same stream twice throws `ConsumerAlreadyAttached`.

To add information to a running execution, send it a signal. It becomes a user message the model sees before its next request:

```ts
await agent.sendSignal({ streamId: "summary-1", content: "Focus on the last ten years." });
```
