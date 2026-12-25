---
title: Threads
description: "Start new conversations, switch between them and list them in one Session."
---

# Threads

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
- **`fork()`** copies a Thread so you can try another direction without changing the original. It does not select the copy; call `switch()` for that. By default it copies the current state; pass `atMessageId` or `atCheckpointId` to fork from an earlier point. [Fork a conversation](fork.md#fork-at-a-message) explains what a fork copies.
- **`delete()`** soft-deletes a Thread: it disappears from lists and reads, and if it was selected the Session has no Thread until you create or switch. **`purge()`** removes a soft-deleted Thread and its records for good; on a Thread that was not deleted first it throws `ThreadNotDeleted`.
- **`get(id)`** returns a handle without selecting the Thread, and `getId()` returns the selected Thread's ID, or `null`.

Thread and model operations run one at a time per Session. Await each one; starting another, or calling `followUp()`, while one is pending throws `SessionBusy`:

```ts
await session.thread.switch("ticket-1042"); // await it...
await session.followUp("Any news?");        // ...before sending input
```

Plugins can veto a switch, fork, rename or delete with the `session.thread.before-switch` and `thread.before-*` gates; the operation then rejects with `OperationDenied`. See [Plugins and hooks](../../plugins/plugins-and-hooks/index.md).
