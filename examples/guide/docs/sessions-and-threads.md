---
title: Sessions and threads
description: Sessions and Threads explained. Continue conversations, queue follow-ups, switch models and fork history.
---

# Sessions and threads

A Session and its Threads turn a one-shot Agent into a continuing conversation.

| Object | Owns |
| --- | --- |
| `Session` | The selected Thread and model, the follow-up queue and event subscriptions. |
| `Thread` | Message history, checkpoints, forks and execution records. |

Both live inside a [Controller](controller.md), which owns the Agent, plugins and storage. Set one up first.

## Why they exist

A direct `agent.generate()` call forgets everything afterward. A conversation needs history, a queue for messages that arrive while the model is busy, and a place to choose a model. A Session is one user's conversation handle: it queues input and picks the model. A Thread holds the history. One Session can switch among several Threads.

## A two-message conversation

```ts
import { Agent, Controller, stream, text } from "@tessar/core";
import { OpenAIChat } from "@tessar/openai";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
});
const controller = new Controller({ id: "my-app", agent });

try {
  await controller.initialize();
  const session = await controller.createSession({
    threadId: "conversation-42",
    scope: { userId: "demo-user" },
  });

  let answers = 0;
  const done = new Promise<void>(resolve => {
    session.subscribe(event => {
      if (event.type === text.delta) process.stdout.write(event.payload.delta);
      if (event.type === stream.end && ++answers === 2) resolve();
      if (event.type === stream.error && event.payload.target !== "consumer") {
        console.error(event.payload.error.message);
        resolve(); // queued input behind a failed execution is discarded
      }
    });
  });

  await session.followUp("My name is Alex.");
  await session.followUp("What is my name?");
  await done;
} finally {
  await controller.dispose();
}
```

`threadId` creates a Thread with that ID and selects it. Without it, call `session.thread.create()` before the first `followUp()`. With persistent storage the Thread survives a restart: restore the Session with `controller.getSession(id, { scope })`, or create a new Session and call `session.thread.switch("conversation-42")`.

## The follow-up queue

`followUp()` accepts a string, a message or an array of messages. It resolves with a receipt `{ id, threadId }` once the input is queued, not when the model finishes. You can call it while work is running: accepted input waits in the queue and starts afterward. Queued and discarded input emits `session.input.queued` and `session.input.discarded`.

- The queue holds at most 100 admissions and 4 MiB per Session. Beyond that, `followUp()` fails with `InputQueueFull`.
- Inspect it with `session.followUp.count()` and `session.followUp.isEmpty()`.
- `session.isIdle()` is true when nothing is running or queued, including while an execution is suspended and waits for `session.resume()`.
- If an execution fails, stops or is cancelled, the input still queued behind it is discarded.

One Session runs one foreground execution. Use separate Sessions for concurrent tabs or jobs.

## Thread operations

```ts
const thread = await session.thread.create({ title: "Billing question" });
await session.thread.switch("conversation-42");
const fork = await session.thread.fork({ id: "conversation-42-copy" });
const page = await session.thread.getHistory({ limit: 20 }); // { items, nextCursor }
```

Other operations are `thread.getId()`, `get(id)`, `list()`, `rename(title)`, `delete()` (a soft delete) and `purge()` (permanent). `fork()` can start from a checkpoint or message with `atCheckpointId` or `atMessageId`, and does not select the fork.

- Creating or switching a Thread needs an idle Session and an empty queue.
- Control operations (Thread create, switch, rename, fork, delete, purge, model switch, resume and recover) run one at a time. Await each one before calling `followUp()`; input sent during one is rejected with `SessionBusy`.
- Every Thread a Session reads or creates is filtered by the Session's `scope`.

A `Thread` handle reads history, checkpoints and execution records. See [Thread](../reference/thread.md) and [state and checkpoints](state-and-checkpoints.md).

## Model selection

The Session holds the selected model for future input.

```ts
console.log(session.model.get());  // "openai/gpt-6.1-sol"
console.log(session.model.name()); // "gpt-6.1-sol"
console.log(session.model.list()); // [{ id, name, profile }, ...]

await session.model.switch("gpt-6-astra", { reasoning: { effort: "high" } });
await session.model.setEffort("low");
```

A bare ID keeps the current provider and connection. Use a full `providerId/modelId` from `list()` to change provider. Each switch applies the destination's defaults plus your options, replacing earlier overrides. Input already accepted keeps the model it was queued with.

`session.model.changed` fires once per persisted change, and `session.thread.switched` when the selected Thread changes. Plugins can veto changes with the `session.model.before-change` and `session.thread.before-switch` gates; see [plugins and hooks](../plugins/plugins-and-hooks.md).

## Suspend, abort and close

- When a tool or hook suspends, the Session emits `stream.suspended`. Answer with `session.resume({ interruptId, value })`. Queued input waits until then.
- `session.abort(reason)` cancels running or suspended work on the selected Thread and discards queued input.
- `session.dispose()` closes one Session. It throws `SessionBusy` while work runs, so call `abort()` first. `controller.dispose()` closes every live Session for you.
- A restored Session never resumes unfinished work by itself. Call `session.resume()` or `session.recover()`.

## Next

- [Streaming](streaming.md) covers the events and `session.state.get()` snapshots a Session emits.
- [State and checkpoints](state-and-checkpoints.md) explain what a Thread persists.
- [Storage](../integrations/storage.md) restores a Session after a restart.
- The [Session reference](../reference/session.md) lists every method and error.
