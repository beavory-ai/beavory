---
title: Messages and history
description: "Send messages, queue them while the Agent is busy, and read the conversation back."
---

# Messages and history

A Session takes messages in and keeps the conversation. You send with `followUp()` and read with `getHistory()` or `session.state`.

## Send messages

`followUp()` takes a string, a message such as `new HumanMessage(...)`, or an array of messages:

```ts
import { HumanMessage } from "@beavory/core";

await session.followUp("Where is my order?");
await session.followUp(new HumanMessage([
  { type: "text", text: "Here is the photo of the damaged box." },
  { type: "image", mediaType: "image/jpeg", data: photoBase64 },
]));

declare const photoBase64: string;
```

Content parts are in the [Messages reference](../../reference/messages.md).

`followUp()` returns a receipt `{ streamId, threadId }`. The stream id is reserved when the input is queued, so you can match the receipt to its `stream.started` and `stream.end` events and read the stored result later with `thread.getStream(receipt.streamId)`. When the answer ends, the last `session.state.get()` carries the same `status`, `reason`, `usage`, `interrupt` and `error` as `agent.generate()` would return.

A second argument takes the same call options as `agent.generate()`, except `id` and `scope`, which the Session owns:

```ts
const controller = new AbortController();
const receipt = await session.followUp("Summarize this ticket.", {
  model: "gpt-5-mini",              // this follow-up only; session.model stays as selected
  modelOptions: { temperature: 0 }, // merged over the selected model's options
  context: { tenant: "acme" },      // passed to hooks as context
  limits: { maxTurns: 4 },
  disabledTools: ["refund_order"],  // not offered to the model for this input
  signal: controller.signal,
});
```

`model` takes an id like `session.model.switch()` does, or a model object. Aborting `signal` while the input waits in the queue drops it with a `session.input.discarded` event whose `cause` is `"cancelled"`. Once it runs, aborting cancels that answer with the signal's reason, and input queued behind it still runs: a call's signal stops only its own work. `session.abort()` cancels the answer and discards the whole queue.

## Message queue

People don't wait for an answer before they type the next message. A Session keeps those messages in order and answers them one after another.

You can call `followUp()` at any time, even while an answer is running. Each call adds one entry to the Session's queue, and entries run one after another, in order:

```ts
session.subscribe(event => {
  if (event.type === "session.input.queued") console.log("queued", event.payload.receipt.streamId);
  if (event.type === "session.input.discarded") console.log("dropped", event.payload.receipt.streamId, event.payload.cause);
});

await session.followUp("Summarize ticket 1042.");
await session.followUp("Then draft a reply to the customer."); // waits for the first answer
console.log(session.followUp.count()); // 1: the second message is still waiting
```

- **Each entry keeps the model that was selected when you queued it.** Switching the model afterwards affects only later input.
- **A failed, stopped or cancelled answer drops what waits behind it.** Every waiting entry is discarded with a `session.input.discarded` event whose `cause` is the status, such as `"failed"`. An answer cancelled through its own call's `signal` is the exception: the entries behind it still run. The follow-ups were written for an answer that did not happen, so Beavory does not run them against a different history. Show the user that the message was not sent, and let them send it again.
- **A paused answer holds the queue.** While an execution waits for [input from a person](suspend-and-resume.md), queued messages wait too, and run after it completes, also when another Session of the same Controller answered it. Messages in another Session that opened the Thread during the pause wait the same way, and run once the answer has ended.
- **The queue lives in memory.** Input that has not started yet is lost if the process stops. Once an entry starts, its message is in the Thread.
- **The queue is bounded.** It holds at most 100 entries and 4 MiB per Session. Beyond that, `followUp()` throws `InputQueueFull`.

`session.isIdle()` is `true` when nothing is running, queued or being admitted. An answer paused for input counts as idle. `session.followUp.count()` and `session.followUp.isEmpty()` read the queue length, and `session.state.get().queuedInputs` carries the same number into your UI.

`followUp()` throws instead of queueing in four cases: `ThreadNotSelected` when the Session has no Thread yet, `SessionBusy` while a Thread or model operation is pending (await it first), `Cancelled` when its `signal` is already aborted, and `Disposed` after the Session is closed.

## History and state

A page that opens an old conversation needs its history. A page that shows a running one needs its current state. A Session gives you both.

There are two ways to read a conversation, for two different jobs.

**`session.thread.getHistory()`** reads committed messages from storage. Use it to load a conversation into a page, export it, or check what the model saw:

```ts
const page = await session.thread.getHistory({ limit: 20 });
for (const message of page.items) console.log(message.role, message.content);
if (page.nextCursor) {
  const older = await session.thread.getHistory({ limit: 20, cursor: page.nextCursor });
}
```

The first page holds the newest messages, in conversation order; `nextCursor` walks back to older ones and is `null` on the last page. Pass `threadId` to read another Thread in scope without selecting it, or `atCheckpointId` to read the history as it was at an earlier [checkpoint](../storage.md#checkpoints). Items are [`Message`](../../reference/messages.md) instances, including tool calls and tool results.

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
