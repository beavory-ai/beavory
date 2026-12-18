---
title: Streaming
description: Use agent.stream() to show text as it arrives, react to tool calls and failures, render a UI from state snapshots and read token usage.
---

# Streaming

`agent.stream()` runs an execution and yields typed events as it happens: text as the model writes it, tool calls, progress, and the end of the run. `generate()` runs the same execution but only returns the final result. Use streaming when a person is watching, or when your code must react to a step while the run is still going.

## Quickstart

```ts
import { Agent, stream, text } from "@tessar/core";
import { OpenAIChat } from "@tessar/openai";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
});

for await (const event of agent.stream("Explain recursion in two sentences.")) {
  if (event.type === text.delta) process.stdout.write(event.payload.delta);
  if (event.type === stream.error) throw new Error(event.payload.error.message);
  if (event.type === stream.end) {
    if (event.payload.error) throw new Error(event.payload.error.message);
    console.log(`\n[${event.payload.status}]`);
  }
}
```

Event names are plain strings such as `"text.delta"`. The exported constants (`text.delta`, `stream.end` and so on) give you autocomplete and catch typos. Checking `event.type` narrows `event.payload` to the matching shape.

A stream has one reader. Iterating the same stream a second time throws `ConsumerAlreadyAttached`.

## When to use it

- **`generate()`** when you only need the final answer, as in a script or a background job.
- **`agent.stream()`** when you show progress or react to events during one execution.
- **`session.subscribe()`** in a conversation. A Session emits the same events for every execution on it; see [Sessions and threads](sessions-and-threads.md).

## React to tool calls

```ts
import { tool } from "@tessar/core";

for await (const event of agent.stream("What is 27 + 15?")) {
  if (event.type === tool.start) console.log("running", event.payload.name);
  if (event.type === tool.update) console.log("progress", event.payload.progress);
  if (event.type === tool.end && event.payload.error) {
    console.error("tool failed:", event.payload.error.message);
  }
}
```

`tool.start` fires when your function begins, `tool.update` for each `context.emit()` call, and `tool.end` when it finishes. A failed tool does not end the run: `tool.end` carries the `error`, and the model receives the failure as the tool result. Earlier, while the model is still writing the call, you see `tool.call.start` and `tool.call.end`; at that point nothing has run yet.

## Handle the end of a run

An execution ends with one of these events:

- `stream.end`, with a `status`: `"completed"`, `"stopped"` (a [limit](executions.md#limit-how-long-a-run-can-go) was reached or a hook stopped it), `"cancelled"` or `"failed"`. A failed run also sets `error`. The payload carries the `output` messages and token `usage`.
- `stream.suspended`, when a tool or hook is waiting for an answer; see [Ask the user before continuing](tools.md#ask-the-user-before-continuing).
- `stream.error`, when Tessar could not run or record the execution at all, for example when it could not start or a resume answer was rejected.

So check both `stream.error` and a `stream.end` whose `error` is set, as the quickstart does. `generate()` throws in both cases.

A `stream.error` whose `payload.target` is `"consumer"` means your loop fell behind, not that the execution failed. Each reader can buffer 512 events or 4 MiB. Beyond that, Tessar detaches the reader with a `ConsumerTooSlow` error and the execution keeps running. Read quickly and move heavy work out of the loop.

## Render from snapshots

Building UI state from individual deltas is error-prone. Instead, render the snapshot that comes with every `state.changed` event:

```ts
import { stateChanged } from "@tessar/core";

for await (const event of agent.stream("Hello")) {
  if (event.type === stateChanged) render(event.payload.state); // render is yours
}
```

The snapshot holds the run's `status`, `messages`, `tools`, any pending `interrupt` and the last `error`. `messages` already includes the assistant message being written, so render `messages` and do not append `currentMessage` again.

- If your renderer is slow, you skip intermediate snapshots instead of falling behind: only the latest pending snapshot is kept.
- On a Session, read the latest snapshot at any time with `session.state.get()`.
- Snapshots are for display only. Do not send them to a model or save them as history; the in-progress draft is not a real message yet.

## Read token usage

```ts
for await (const event of agent.stream("Summarize the plot of Hamlet.")) {
  if (event.type === stream.end) {
    const { inputTokens, outputTokens } = event.payload.usage.metrics;
    console.log(inputTokens.knownTotal, outputTokens.knownTotal);
  }
}
```

`knownTotal` is `null` when the provider did not report that number. Each metric's `coverage` says whether every model call in the run reported it (`"complete"`), only some did (`"partial"`), or none did (`"unavailable"`). `generate()` returns the same `usage` on its result.

## Next

| Goal | Start here |
| --- | --- |
| Stream a conversation | [Sessions and threads](sessions-and-threads.md) |
| Stream from a browser through a server | [Client](client.md) |
| Answer a paused tool | [Tools](tools.md#ask-the-user-before-continuing) |
| Log or trace every event | [Logger](../plugins/logger.md) |
| See every event, its payload and their order | [Reference: Events and hooks](../reference/events-and-hooks.md) |
