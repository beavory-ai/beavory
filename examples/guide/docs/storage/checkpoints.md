---
title: Checkpoints
description: "What is saved while an Agent works, and when."
---

# Checkpoints

A checkpoint is a saved position in a conversation. You rarely read one yourself, but they decide what you can continue after a restart.

## What is saved

| Saved | Read it with |
| --- | --- |
| Messages, including tool calls and tool results | `session.thread.getHistory()` |
| Checkpoints: one at each point a recovery needs, with where a running answer stands | `thread.listCheckpoints()`, `thread.getCheckpoint(id)`, `thread.snapshot()` |
| Execution records: each answer (a **Stream**), its turns, model attempts and tool executions, with status, timing, usage and errors | `thread.listStreams()`, `listTurns()`, `listModelAttempts()`, `listToolExecutions()` |
| Pending and answered questions from paused tools or hooks | `session.state.get().interrupt`, `thread.listInterrupts()` |
| The Session: its scope, metadata, selected Thread and model | `controller.listSessions()`, `controller.getSession()` |
| [Plugin state](../../plugins/plugins-and-hooks/state.md#save-it-with-the-conversation) | The plugin's hooks, or `thread.snapshot()` |
| [Independent records](records.md#store-independent-records) | `storage.records` |

Some things are **not** saved:

- **Input queued with `followUp()` that has not started yet.** It lives in the Session's memory, and a crash loses it. Once an answer starts, its input message is in the first checkpoint.
- **`session.state.get()` snapshots and `state.changed` events.** They are built from events for rendering. A restored Session rebuilds its snapshot once from storage.
- **Your `subscribe()` observers.** Subscribe again after you restore a Session.
- **Text while it streams.** A reply is saved when the model finishes it. A crash in the middle of a reply loses the partial text; see [Recover after a crash](../sessions/recovery.md#recover-an-answer).

To inspect a Thread, get a handle and read its pages:

```ts
const thread = await session.thread.get("conversation-42");
if (thread) {
  const { activeStreamId, usage, state } = await thread.snapshot();
  const streams = await thread.listStreams({ limit: 10 });
  const failedTools = await thread.listToolExecutions({ status: "failed" });
  console.log(activeStreamId, usage, state.messages.length, streams.items.map(item => item.status), failedTools.items.length);
}
```

Every list returns `{ items, nextCursor }`, 50 items by default and at most 200 per page; pass `nextCursor` back as `cursor` for the next page. The four execution lists take a `status`, such as `"failed"`, applied before paging. `snapshot()` returns the current checkpoint plus `activeStreamId`, the answer that is running, paused or left unfinished (otherwise `null`), and `usage`, the token totals of every model call in the Thread. [Storage](../../integrations/storage.md#read-stored-data) shows more queries.

## What a checkpoint holds while an answer runs

A checkpoint also records where the running answer is. That includes the `context` passed to `generate()` or `followUp()`, after the Agent's `contextSchema` has checked it. It lets a resume or recovery, even after a restart, continue with the same context. Every checkpoint the answer writes stores it, and those checkpoints stay in the Thread's history after the answer ends: `thread.listCheckpoints()`, `thread.getCheckpoint(id)` and the HTTP checkpoint routes return them until the Thread is deleted, and the database keeps them until you [`purge()`](leases.md#what-each-backend-guarantees) it. Only the `Terminal` checkpoint, which becomes the current one, has `execution: null`. It is stored as plain data: do not put secrets or data you must not keep in it.

## How checkpoints are written

A Thread's checkpoints form a chain. Each one has a `revision` one higher than its parent and a `cause` that says why it was written:

| Cause | Written when |
| --- | --- |
| `ThreadCreated`, `ForkCreated` | A Thread is created or forked |
| `InputCommitted` | An answer starts and its input is added to the history |
| `MessageCommitted` | The model's reply, a tool result, a delivered signal, an output repair message or the output of a handled input is added to the history |
| `ExecutionTransition` | A model call or a tool is about to run, a tool returned its result, a model call failed, a model call that a hook or tool made itself ended, a hook returned a decision, or a signal was accepted |
| `PluginStateCommitted` | A plugin saves its state on purpose with `context.state.commit()` |
| `Suspended`, `Resumed` | An answer pauses for input, or continues after it |
| `Terminal` | An answer ends: completed, stopped, failed or cancelled |

Plugins can observe every checkpoint with the `checkpoint.committed` event. A plain question and answer writes four: `InputCommitted`, one `ExecutionTransition` before the model call, `MessageCommitted` for the reply and `Terminal`. A turn that calls a tool adds five: before the tool runs, its result, its message, the next model call and its reply. What changes in between, such as a turn that starts or ends, is saved with the next checkpoint. A pause, `context.state.commit()`, an accepted signal and each decision a hook returns write a checkpoint at once. You rarely read them one by one; they exist so that Beavory always has a recent, consistent position to continue from.

This is how an Agent in a [Controller](../controller/index.md) works, with or without a Session. A standalone Agent has no storage to recover from, so it does not write its steps. It writes a checkpoint when it pauses, which holds everything up to that point, and then one for each answer, for a signal sent while it waits, and for the end. An execution that never pauses writes none and sends no `checkpoint.committed`.

Each checkpoint is written in one atomic step that also checks the Thread's revision and the writer's lease. Beavory sends only the messages that are new since the previous checkpoint, not the whole history. A checkpoint, the messages it adds and the execution records it changes become visible together or not at all. If two writers race, the second commit is refused with `CommitConflict` or `OwnershipLost` instead of overwriting the first.

Old checkpoints stay readable. `thread.listCheckpoints()` lists them oldest first, and you can read the history as it was at any of them:

```ts
const { items } = await thread.listCheckpoints({ limit: 200 });
const firstAnswer = items.find(checkpoint => checkpoint.cause === "Terminal");
if (firstAnswer) {
  const before = await thread.getHistory({ atCheckpointId: firstAnswer.id });
  console.log(before.items.length); // the history right after the first answer ended
}
```
