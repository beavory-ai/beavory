---
title: Streaming
description: An execution is a stream of typed events. Learn the event lifecycle, usage reporting and state.changed snapshots.
---

# Streaming

`agent.stream()` returns an `AsyncIterable` of typed events: text and reasoning tokens, tool calls, usage and lifecycle changes. `generate()` consumes the same events and returns only the final result.

## Why it exists

An agent run can take many seconds and several model and tool steps. Events let a UI show progress as it happens, and let your code react to a tool call, a suspension or a failure at the moment it occurs. The event names are plain strings with exported constants for autocomplete.

## Consume events

```ts
import { stream, text, tool } from "@tessar/core";

for await (const event of agent.stream("What is 27 + 15?")) {
  if (event.type === text.delta) process.stdout.write(event.payload.delta);
  if (event.type === tool.end && event.payload.error) {
    console.error("tool failed:", event.payload.error.message);
  }
  if (event.type === stream.error) throw Error(event.payload.error.message);
  if (event.type === stream.end) console.log(event.payload.usage.metrics);
}
```

Checking `event.type` narrows the payload. A Session emits the same events through `session.subscribe()`.

## Event lifecycle

A run with one tool call looks like this:

```text
stream.started -> input.received
  turn.start (0)
    model.start -> text/reasoning start, delta, end + tool.call start, end -> model.end
    tool.start -> tool.end
  turn.end
  turn.start (1)
    model.start -> text start, delta, end -> model.end
  turn.end
stream.end
```

| Event | Meaning |
| --- | --- |
| `text.start/delta/end`, `reasoning.start/delta/end` | A text or reasoning part opens, grows and closes. Reasoning is whatever the provider exposes. |
| `tool.call.start/end` | The model is writing a tool call. Arguments appear at `end`; nothing has run yet. |
| `tool.start`, `tool.update`, `tool.end` | Execution begins, reports progress, and finishes. `tool.end` has `status` and an `error` field that is `null` on success. |
| `stream.suspended`, `stream.resumed` | The run is waiting for input, or continues. |
| `stream.end` | The run finished, with `status`, `error`, `output` and `usage.metrics`. |
| `stream.error` | The execution failed, or a slow consumer was detached (`target: "consumer"`). |
| `state.changed` | A new immutable snapshot is available. |

Every event has a `timestamp`. A `stream.error` with `target: "consumer"` means your consumer fell behind and was detached; the execution itself keeps running.

Ordinary events are buffered up to 512 events or 4 MiB per consumer. A slower consumer receives `ConsumerTooSlow`. Read fast, and do heavy work off the iteration loop.

## Usage

`stream.end` carries `usage.metrics`. Each metric (`inputTokens`, `outputTokens`, `reasoningOutputTokens`, `totalTokens` and cache metrics) has a `knownTotal`, which is `null` if the provider did not report it, and a `coverage` of `"complete"`, `"partial"` or `"unavailable"`.

## Render from snapshots

Collecting deltas yourself is error-prone. Instead, listen for `state.changed` and render the complete snapshot:

```ts
for await (const event of agent.stream("Hello")) {
  if (event.type === "state.changed") render(event.payload.state); // render is yours
}
```

The snapshot has `status`, `error`, the pending `interrupt`, `messages`, `tools` and, for Sessions, `queuedInputs`. `messages` already includes the in-progress assistant draft, also available as `currentMessage`. Render `messages` once and do not append `currentMessage` again. Draft parts carry a UI-only `status` of `streaming`, `completed` or `interrupted`. Never send a draft to a provider or save it as history.

Iterator delivery keeps only the latest pending `state.changed`, so a slow renderer skips intermediate snapshots rather than falling behind. On a Session, read the latest snapshot at any time with `session.state.get()`.

Snapshots are for rendering, not model context or checkpoints, and never cause storage writes.

## Next

- [Agents](agents.md) cover execution options.
- [Sessions and threads](sessions-and-threads.md) show `session.subscribe()` in a conversation.
- The Reference lists [every event and payload](../reference/events-and-hooks.md).
