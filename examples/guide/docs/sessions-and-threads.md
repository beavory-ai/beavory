---
title: Sessions and threads
description: Controller, Session and Thread explained. Continue conversations, queue follow-ups, switch models and fork history.
---

# Sessions and threads

Three objects turn a one-shot Agent into a continuing conversation.

| Object | Owns |
| --- | --- |
| `Controller` | Plugin setup, shared services, storage lifecycle and Session creation. Owns one Agent. |
| `Session` | The selected thread and model, the follow-up queue and event subscriptions. |
| `Thread` | Message history, checkpoints, forks and execution records. |

## Why they exist

A direct `agent.generate()` call forgets everything afterward. A conversation needs history, a queue for messages that arrive while the model is busy, and a place to choose a model. Splitting these keeps the Agent simple: the Controller manages lifecycle, a Session represents one user's conversation, and a Thread holds its history. One Session can select among several Threads.

Registering an Agent never creates a Controller or Session by itself. You create them when you need them.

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

  session.subscribe(event => {
    if (event.type === text.delta) process.stdout.write(event.payload.delta);
    if (event.type === stream.error) console.error(event.payload.error.message);
  });

  await session.followUp("My name is Alex.");
  await session.followUp("What is my name?");
  // Wait for the stream.end events before disposing; see "Next".
} finally {
  await controller.dispose();
}
```

`threadId` on `createSession()` creates a new Thread before publishing the Session with that selection. If Thread preparation fails, the Session ID remains available for retry. If the Session write fails after Thread creation, the scoped Thread list retains that Thread. Without `threadId`, call `session.thread.create()` before the first `followUp()`. With persistent storage the Thread survives a restart, so on later runs create the Session without `threadId` and call `session.thread.switch("conversation-42")`, or restore the Session with `controller.getSession(id, { scope })`.

## The follow-up queue

`followUp()` accepts a string, a message or an array of messages. It resolves with a receipt `{ id, threadId }` once the input is queued, not when the model finishes. You can call it while work is running: accepted input waits in the queue and starts afterward. Queued and discarded input emits `session.input.queued` and `session.input.discarded`.

The queue holds at most 100 admissions and 4 MiB per Session. Beyond that, `followUp()` fails with `InputQueueFull`. Inspect it with `session.followUp.count()` and `session.followUp.isEmpty()`. `session.isIdle()` is true when nothing is running, including while suspended and awaiting `session.resume()`.

One Session runs one foreground execution. Use separate Sessions for concurrent tabs or jobs.

## Thread operations

```ts
const thread = await session.thread.create({ title: "Billing question" });
await session.thread.switch("conversation-42");
const fork = await session.thread.fork({ id: "conversation-42-copy" });
const page = await session.thread.getHistory({ limit: 20 }); // { items, nextCursor }
```

Other operations are `thread.getId()`, `get(id)`, `list()`, `rename(title)`, `delete()` (a soft delete) and `purge({ threadId })` (permanent). `fork()` can start from a specific checkpoint or message with `atCheckpointId` or `atMessageId`.

Creating or switching a Thread needs an idle Session and an empty queue. Control operations (create, switch, fork, rename, model switch and resume) run one at a time. Await each one before calling `followUp()`; input sent during one is rejected with `SessionBusy`.

Restore a Session after a restart with `controller.getSession(id, { scope })`. A restored handle never resumes unfinished work by itself.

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

## Lifecycle

`session.abort(reason)` cancels active work and frees the Thread. `controller.dispose()` closes its Sessions, discards queued input and emits `session.closed` before plugin cleanup. `session.scope()` filters stored state, but your backend still owns authentication and authorization.

## Next

- [Streaming](streaming.md) covers the events and `session.state.get()` snapshots a Session emits.
- [State and checkpoints](state-and-checkpoints.md) explain what a Thread persists.
- The Guides section covers storage backends that survive restarts.
