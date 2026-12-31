---
title: Threads and forks
description: "Keep several conversations, switch between them, and fork one to try again."
---
# Threads and forks

A chat app usually has a sidebar with several conversations. Each one is a Thread, and one Session can move between them.

## Create, switch and manage Threads

A Session continues its selected Thread until you change it:

```ts
const billing = await session.thread.create({ title: "Billing question" }); // creates and selects it
await session.thread.switch("ticket-1042");                                 // back to the earlier one

const { items } = await session.thread.list({ limit: 20 });
for (const info of items) console.log(info.id, info.metadata.title, info.updatedAt);

await session.thread.rename("Order 42 delivery", { threadId: "ticket-1042" });
const copy = await session.thread.fork({ id: "ticket-1042-what-if" }); // not selected
```

- **`create()`** takes `id`, `title`, `metadata` and `messages`. The title is stored as `metadata.title`. `messages` seeds the history, for example with a conversation imported from another system; it is not sent to the model until the next `followUp()`.
- **`switch(id)`** selects an existing Thread in the Session's scope and emits `session.thread.switched`. A Thread outside the scope throws `ThreadNotFound`. The Session's snapshot is rebuilt from the new Thread, so a UI rendering from `state.get()` shows the other conversation right away.
- **`create()` and `switch()` need an idle Session with an empty queue**, so the queued input cannot end up in the wrong conversation. While an answer is running or input is queued, they throw `SessionBusy`. Wait for the answer, or call `session.abort()`, first. A paused answer does not block them; it stays paused on its own Thread.
- **`list()`** returns the Threads that this Session's Agent created or forked, so Agents that share one storage do not see each other's in their lists. `switch(id)` and `get(id)` still open any Thread in the scope.
- **`fork()`** copies a Thread so you can try another direction without changing the original. It does not select the copy; call `switch()` for that. By default it copies the current state; pass `atMessageId` or `atCheckpointId` to fork from an earlier point. [Fork a conversation](#fork-a-conversation) explains what a fork copies.
- **`delete()`** soft-deletes a Thread: it disappears from lists and reads, and if it was selected the Session has no Thread until you create or switch. **`purge()`** removes a soft-deleted Thread and its records for good; on a Thread that was not deleted first it throws `ThreadNotDeleted`.
- **`get(id)`** returns a handle without selecting the Thread, and `getId()` returns the selected Thread's ID, or `null`.

Thread and model operations run one at a time per Session. Await each one; starting another, or calling `followUp()`, while one is pending throws `SessionBusy`:

```ts
await session.thread.switch("ticket-1042"); // await it...
await session.followUp("Any news?");        // ...before sending input
```

Plugins can veto a switch, fork, rename or delete with the `session.thread.before-switch` and `thread.before-*` gates; the operation then rejects with `OperationDenied`. See [Plugins and hooks](../../plugins/plugins-and-hooks/index.md).

## Fork a conversation

An "edit and try again" button needs the conversation as it was before that message. A fork gives you a copy to continue in, and leaves the original alone.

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
