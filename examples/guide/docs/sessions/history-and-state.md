---
title: History and state
description: "Read a conversation from storage, or draw it from a live snapshot."
---

# History and state

A page that opens an old conversation needs its history. A page that shows a running one needs its current state. A Session gives you both.

## Read history and state

There are two ways to read a conversation, for two different jobs.

**`session.thread.getHistory()`** reads committed messages from storage. Use it to load a conversation into a page, export it, or check what the model saw:

```ts
const page = await session.thread.getHistory({ limit: 20 });
for (const message of page.items) console.log(message.role, message.content);
if (page.nextCursor) {
  const older = await session.thread.getHistory({ limit: 20, cursor: page.nextCursor });
}
```

The first page holds the newest messages, in conversation order; `nextCursor` walks back to older ones and is `null` on the last page. Pass `threadId` to read another Thread in scope without selecting it, or `atCheckpointId` to read the history as it was at an earlier [checkpoint](../storage/checkpoints.md). Items are [`Message`](../../reference/messages.md) instances, including tool calls and tool results.

**`session.state.get()`** returns a snapshot built for rendering. It never reads storage: the Session builds it once when you create, restore or switch, then updates it from events. Each update is also sent as a `state.changed` event:

```ts
import { stateChanged } from "@beavory/core";

session.subscribe(stateChanged, event => {
  const { status, messages, currentMessage, tools, interrupt, queuedInputs, error } = event.payload.state;
  render({ status, messages, currentMessage, tools, interrupt, queuedInputs, error });
});
declare function render(view: object): void;
```

| Field | What it holds |
| --- | --- |
| `status` | `"idle"` before the first answer, and after a restore or switch when nothing is in progress on the Thread, `"running"` while an answer streams, then that answer's final status, such as `"completed"` or `"suspended"`. A restore or switch shows `"failed"`, with that answer's `streamId`, `error`, `reason` and `usage`, while a failed answer is still the Thread's latest work and can be [retried](../agents/errors-and-retries.md#retry-a-failed-execution). `"closed"` after the Session is disposed. |
| `messages` | Every message of the Thread, plus the one being streamed, in order |
| `currentMessage` | The assistant message being streamed, or `null` |
| `tools` | Tool calls of the current answer with their status, progress and result |
| `interrupt` | The pending question while an answer is paused, or `null` |
| `usage` | Token usage of the current answer, updated after each model request |
| `reason` | Why the last answer stopped, failed or paused, or `null` |
| `threadId`, `streamId` | The Thread and the answer the snapshot shows |
| `queuedInputs` | How many messages wait in the queue |
| `error` | The last answer's error, or `null` |

Render from the snapshot when your UI shows a whole conversation, and from individual events when you only print text. [Streaming](../agents/streaming.md) compares the two.
