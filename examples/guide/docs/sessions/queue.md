---
title: Message queue
description: "What happens to messages that arrive while the Agent is still answering."
---

# Message queue

People don't wait for an answer before they type the next message. A Session keeps those messages in order and answers them one after another.

## Queueing while busy

You can call `followUp()` at any time, even while an answer is running. Each call adds one entry to the Session's queue, and entries run one after another, in order:

```ts
session.subscribe(event => {
  if (event.type === "session.input.queued") console.log("queued", event.payload.receipt.streamId);
  if (event.type === "session.input.discarded") console.log("dropped", event.payload.receipt.streamId, event.payload.cause);
});

await session.followUp("Summarize ticket 1042.");
await session.followUp("Then draft a reply to the customer."); // waits for the first answer
console.log(session.queue.count()); // 1: the second message is still waiting
```

- **Each entry keeps the model that was selected when you queued it.** Switching the model afterwards affects only later input.
- **A failed, stopped or cancelled answer drops what waits behind it.** Every waiting entry is discarded with a `session.input.discarded` event whose `cause` is the status, such as `"failed"`. An answer cancelled through its own call's `signal` is the exception: the entries behind it still run. The follow-ups were written for an answer that did not happen, so Beavory does not run them against a different history. Show the user that the message was not sent, and let them send it again.
- **A paused answer holds the queue.** While an execution waits for [input from a person](suspend-and-resume.md), queued messages wait too, and run after it completes, also when another Session of the same Controller answered it. Messages in another Session that opened the Thread during the pause wait the same way, and run once the answer has ended.
- **The queue lives in memory.** Input that has not started yet is lost if the process stops. Once an entry starts, its message is in the Thread.
- **The queue is bounded.** It holds at most 100 entries and 4 MiB per Session. Beyond that, `followUp()` throws `InputQueueFull`.

`session.isIdle()` is `true` when nothing is running, queued or being admitted. An answer paused for input counts as idle. `session.queue.count()` and `session.queue.isEmpty()` read the queue length, and `session.state.get().queuedInputs` carries the same number into your UI.

`followUp()` throws instead of queueing in four cases: `ThreadNotSelected` when the Session has no Thread yet, `SessionBusy` while a Thread or model operation is pending (await it first), `Cancelled` when its `signal` is already aborted, and `Disposed` after the Session is closed.
