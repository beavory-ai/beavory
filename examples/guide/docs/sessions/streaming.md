---
title: Streaming
description: "Show the answers of a conversation as they are written, from events or from the Session's state."
---

# Streaming

`followUp()` returns before the model answers. The answer arrives as events, which every subscriber of the Session receives.

## Print text as it arrives

Subscribe once, before the first message. The subscription stays for the whole conversation:

```ts
import { stream, text, tool } from "@beavory/core";

session.subscribe(text.delta, event => process.stdout.write(event.payload.delta));
session.subscribe(tool.start, event => console.log(`\n[${event.payload.toolName}]`));
session.subscribe(stream.end, event => console.log(`\n(${event.payload.status})`));

await session.followUp("Where is my order?");
```

`subscribe(name, observer)` receives one kind of event, with a typed payload. `subscribe(observer)` receives all of them. Both return a function that ends the subscription:

```ts
const off = session.subscribe(stream.end, event => console.log(event.payload.status));
off();
```

- **An error in your observer doesn't stop the answer.** It is reported as a diagnostic event.
- **Observers only watch.** Beavory does not wait for them. To change or block something, write a [plugin hook](../../plugins/plugins-and-hooks/hooks.md).
- **The Session adds its own events**, such as `session.input.queued` and `session.thread.switched`, to those of the running answer.
- **Subscriptions are not stored.** Subscribe again after you [restore a Session](index.md#restore-after-a-restart).

The events of one answer, and their order, are the same as for a direct Agent call: see [Events and their order](../agents/streaming.md#events-and-their-order).

## Match an answer to its message

`followUp()` returns the ID of the answer it will start. Compare it with `event.streamId` when several messages are waiting:

```ts
const receipt = await session.followUp("Summarize this ticket.");

const off = session.subscribe(stream.end, event => {
  if (event.streamId !== receipt.streamId) return;
  off();
  console.log("The summary ended:", event.payload.status);
});
```

## Draw a chat from the state

For a chat window, don't collect the pieces yourself. Every change also sends the complete state of the conversation:

```ts
import { stateChanged } from "@beavory/core";

draw(session.state.get()); // the page before the first event
session.subscribe(stateChanged, event => draw(event.payload.state));

declare function draw(state: object): void;
```

The state holds the messages, the answer being written, the running tools and a pending question. [History and state](messages.md#history-and-state) lists every field.

## In a browser

A browser follows the same state over HTTP with the client: `session.state.stream()`. See [Client: Sessions](../client/sessions.md).
