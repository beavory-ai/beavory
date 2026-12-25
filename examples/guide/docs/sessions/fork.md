---
title: Fork a conversation
description: "Copy a conversation at any message and continue in another direction."
---

# Fork a conversation

An "edit and try again" button needs the conversation as it was before that message. A fork gives you a copy to continue in, and leaves the original alone.

## Fork at a message

A fork copies a Thread so you can try another direction, such as "what if the customer had chosen express shipping", without touching the original:

```ts
const { items } = await session.thread.getHistory({ limit: 50 });
const firstAnswer = items.find(message => message.role === "assistant");
if (!firstAnswer) throw new Error("Nothing to fork yet");

const fork = await session.thread.fork({ id: "what-if", atMessageId: firstAnswer.id });
await session.thread.switch(fork.id); // needs an idle Session
await session.followUp("What if I choose express shipping instead?");
```

The fork holds the conversation up to and including the first answer, and the new question continues from there. The original Thread is unchanged.

- **Where to fork.** Without options, `fork()` copies the current state. `atMessageId` forks at the first checkpoint whose history ends with that message, which is what an "edit and retry from here" button needs. `atCheckpointId` forks at a checkpoint from `listCheckpoints()`.
- **What the fork gets.** The messages up to the fork point, the Thread's instructions and metadata, and Thread-owned [plugin state](../../plugins/plugins-and-hooks/state.md#save-it-with-the-conversation), each according to its `fork` rule. The new Thread remembers its parent (`parentThreadId`, `sourceCheckpointId`) and starts with a `ForkCreated` checkpoint. Pass `metadata` to add to the copied metadata.
- **What it does not get.** Execution records, such as Streams and tool executions, stay with the original, and so do pending questions. The fork starts idle.
- **Unsafe fork points.** A fork point must not contain tool calls still waiting for results, because the fork would start with a question the model asked and nobody answered. Such points throw `UnsafeForkPoint`; `listCheckpoints()` marks safe ones with `forkable: true` and explains the others in `unsafeReason`, such as `UnresolvedToolCalls`.
- `fork()` does not select the new Thread. Call `switch()` to continue in it.

A forked Thread keeps a reference to its parent, so you cannot purge a Thread while a fork still points at it (`ThreadReferenced`).
