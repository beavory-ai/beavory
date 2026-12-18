---
title: State and checkpoints
description: How Tessar saves progress. Learn what a checkpoint holds, how suspend and resume use it, and how plugins keep state.
---

# State and checkpoints

Core records the progress of every execution as checkpoints on a Thread. A checkpoint is a durable snapshot of the conversation and execution state at a safe boundary. Storage is in memory by default; a storage plugin makes it survive restarts.

## Why it exists

A run can wait minutes for a user's answer, be cancelled, or be interrupted by a crash. Checkpoints let Tessar resume, recover or fork a conversation from a known point instead of starting over. They also give plugins a place to keep state that stays consistent with the conversation.

## What is saved

Thread history, execution records (streams, turns, model attempts, tool executions), interruptions and plugin state all go through the storage backend. Inspect them from a Thread:

```ts
const thread = await session.thread.get("conversation-42");
if (!thread) throw new Error("Thread not found");

const history = await thread.getHistory({ limit: 20 });
const checkpoints = await thread.listCheckpoints({ limit: 10 });
const failedTools = await thread.listToolExecutions({ status: "failed" });
console.log(history.items.length, checkpoints.items.length, failedTools.items.length);
```

List methods return `{ items, nextCursor }` and accept `limit` and `cursor`. The execution lists `listStreams()`, `listTurns()`, `listModelAttempts()` and `listToolExecutions()` also accept a `status`; `listInterrupts()` accepts `pending`, `resolved` or `cancelled`. Plugins observe commits with the `checkpoint.committed` event.

Snapshots from `state.changed` are not checkpoints. They are transient render projections and never written to storage; see [streaming](streaming.md).

## Suspend and resume

Suspension is built on checkpoints. When a tool or a decision hook suspends, Tessar persists the request and emits `stream.suspended`. The execution waits. When you call `resume()` with an answer, it continues from the saved checkpoint with the original model and options. The tool's `execute()` is not run again.

```ts
await session.resume({ interruptId, value: { selected: ["postgres"] } });
```

Awaiting `resume()` or `recover()` holds the Session's control lock until the execution is admitted or rejected. After a restart, restore the Session with `controller.getSession(id)` first, then resume. A restored Session does not resume unfinished work on its own.

Checkpoints do not make external actions exactly-once. A tool that calls an outside service needs its own idempotency, or the tool recovery contract, so an uncertain outcome after a crash can be reconciled.
When reconciliation returns `safeToRetry`, the retry uses the original tool call's budget slot.

## Forks

`session.thread.fork()` copies a Thread at a checkpoint or message, using `atCheckpointId` or `atMessageId`. The fork point must not contain unresolved tool calls. The fork gets the source's messages, instructions, metadata and thread-owned plugin state (per each state's `fork` rule), plus a link to its parent Thread. Execution records such as streams and turns stay with the source.

## Plugin state

A plugin defines a named, versioned state namespace. It is saved in the Thread's checkpoints, so it rewinds and forks with the conversation.

```ts
import { turn, type Plugin, type PluginContext } from "@tessar/core";

class TurnCounterPlugin implements Plugin {
  readonly id = "turn-counter";

  setup(tessar: PluginContext): void {
    const counter = tessar.state.define<{ turns: number }>({
      namespace: "turns",
      schemaVersion: 1,
      initial: { turns: 0 },
      fork: "copy", // or "reset", or a function
    });

    tessar.hook(turn.start, (_event, context) => {
      const { turns } = context.state.get(counter);
      context.state.update(counter, { turns: turns + 1 });
    });
  }
}
```

`migrate(value, fromVersion)` upgrades stored data when `schemaVersion` changes. State is available at supported transform and decision boundaries and at lifecycle events such as `turn.start`.

`context.state.withOwner({ type: "stream" | "turn", id })` scopes state to one Stream or Turn. That state is dropped from the final checkpoint when its Stream ends; only Thread-owned state carries into later Streams.

Small state that belongs to an Agent or Session rather than a Thread uses `context.state.owned({ type, id })` with explicit compare-and-set. It has its own lifetime: it is not atomic with a Thread checkpoint and a fork does not rewind it. Indexed queries or atomic job claims belong in plugin-owned storage.

## Next

- [Sessions and threads](sessions-and-threads.md) cover selecting, forking and restoring.
- [Plugins and hooks](../plugins/plugins-and-hooks.md) cover the hooks that read state.
- The Guides section covers persistent storage backends.
