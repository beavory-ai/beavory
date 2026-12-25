---
title: Send messages
description: "Send text or images to a Session, with options for one message."
---

# Send messages

`followUp()` adds the next message to the conversation. The Session keeps the order and starts the answer.

## Use `followUp()`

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
  signal: controller.signal,
});
```

`model` takes an id like `session.model.switch()` does, or a model object. Aborting `signal` while the input waits in the queue drops it with a `session.input.discarded` event whose `cause` is `"cancelled"`. Once it runs, aborting cancels that answer with the signal's reason, and input queued behind it still runs: a call's signal stops only its own work. `session.abort()` cancels the answer and discards the whole queue.
