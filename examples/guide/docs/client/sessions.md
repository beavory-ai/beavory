---
title: Sessions
description: "Hold a conversation, reload it, reconnect to it and answer its questions."
---
# Sessions

For a chat, use a Session: the server keeps the messages and the client follows its state.

## Hold a conversation

A Session keeps the conversation on the server: its Threads, its history and a queue of input. It works only for an Agent the server registered through a [Controller](../server/index.md#add-sessions-with-a-controller); the Agent's descriptor then has `links.sessions`. For any other Agent the server answers 404 `SessionsNotSupported`.

```ts
const agent = client.getAgent("assistant");

const session = await agent.sessions.create();
await session.thread.create({ title: "Research" });

const stop = new AbortController();
const events = await session.state.stream({ signal: stop.signal });
const receiving = (async () => {
  try {
    for await (const event of events) console.log(event.payload.state.status);
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  }
})();

await session.followUp("Research solid-state batteries.");

// When the view closes:
stop.abort();
await receiving;
```

It prints `idle` for the current state, then `running` for each change of the turn, then `completed`, and keeps waiting for the next turn.

- **Open the stream first.** `followUp()` queues the input and returns a receipt, `{ streamId, threadId }`, not the answer. The stream id is reserved when the input is queued, so `session.thread.get(threadId).getStream(streamId)` reads that run once it has started. The answer arrives as state on the stream; a stream opened later starts from the current state and misses nothing it needs, but shows no progress until it opens.
- **The stream stays open between turns.** A `completed` status ends one turn, not the stream. Each `followUp()` starts a new turn, or waits in the queue if one is running; `state.queuedInputs` counts the waiting ones.
- **Create a Thread before the first input.** A new Session has no Thread, and `followUp()` then fails with 409 `ThreadNotSelected`. `thread.create()` selects the new Thread for you. Pass `threadId` to `sessions.create()` to start on an existing one instead.
- **Pass call options per turn.** `followUp(input, { model, modelOptions, context, limits, disabledTools, outputSchema })` applies them to that turn only, as in core; the Session owns the stream id and scope.
- **Signal the selected Thread.** `session.sendSignal({ content })` adds a user message the model sees before its next request, or starts a turn when the Thread is idle.
- **Stop work explicitly.** Closing the stream only stops viewing. `session.abort({ reason })` stops the running turn. `session.dispose()` releases the server's handle; the Session stays stored and reopens on its next request.

`sessions.create()` also takes an `id`, `metadata` and a `model`, and `agent.sessions.list()` pages through the Sessions you may see.

## Reload a conversation

Store the Agent, Session and Thread IDs, for example in the URL of your page. `sessions.get()` and `thread.get()` build handles without a request:

```ts
const session = client.getAgent(agentId).sessions.get(sessionId);
const state = await session.state.get();
const history = await session.thread.get(threadId).getHistory({ limit: 50 });
console.log(state.status, history.items.length, history.nextCursor);
```

- **`state.get()`** returns the same state a stream sends: enough to render the current conversation.
- **`getHistory()`** pages through the Thread's messages, oldest first. Lists return `{ items, nextCursor }`; pass `nextCursor` back as `cursor` to read the next page, until it is `null`. `limit` is 1 to 200.
- A Thread also lists its checkpoints, streams, turns, model attempts, tool executions and interrupts, for an audit view or a debugger; see [ThreadClient](../../reference/client.md#threadclient).

## Manage Threads and models

A Session has one selected Thread at a time; input goes to it.

```ts
const threads = await session.thread.list();
await session.thread.switch(threads.items[0]!.id);
await session.thread.rename("Battery research", { threadId: threads.items[0]!.id });

const branch = await session.thread.fork({ threadId: threads.items[0]!.id });
await session.thread.switch(branch.id);

const models = await session.model.list();
await session.model.switch(models[0]!.id, { modelOptions: { temperature: 0.2 } });
```

- **`fork()`** copies a Thread, at its latest point or at an earlier checkpoint or message, into a new one, to try another direction without losing the original.
- **`delete()`** marks a Thread deleted; **`purge()`** removes one that is already deleted for good.
- **`model.list()`** returns the models the Session may switch to, and **`model.switch(model, { modelOptions })`** selects one for the Session: an id from the list, a model ID on the current provider, or a `{ providerId, modelId }` reference. `modelOptions` apply over the model's defaults. `model.setEffort(level)` sets the reasoning effort when the model supports it.

Creating, switching or renaming a Thread while a turn runs fails with 409 `SessionBusy` or `ThreadBusy`; wait for the turn to end, or abort it first. A model switch during a turn is accepted.

## Reconnect

Phones change networks and laptops sleep. The run goes on without the browser, so you only need to look at it again.

Connections drop: a laptop sleeps, a phone changes networks, a proxy closes a stream that was silent too long, a server restarts. The client does not reconnect for you, and how you recover depends on the stream.

**A Session's state stream** is the one built for reconnecting. Each new stream starts with the current state, and every snapshot is complete, so opening it again is all you need:

```ts
import { BeavoryClientError, type SessionClient, type State } from "@beavory/client";

const RECONNECT_DELAY_MS = 1000;
const SERVER_ERROR = 500;

async function watch(session: SessionClient, render: (state: State) => void, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      for await (const event of await session.state.stream({ signal })) render(event.payload.state);
    } catch (error) {
      if (signal.aborted) return;
      // 401, 403 or 404 will fail again: let the caller handle them.
      if (BeavoryClientError.isInstance(error) && error.status !== undefined && error.status < SERVER_ERROR) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS));
  }
}
```

- **Nothing is replayed, and nothing needs to be.** The first snapshot after reconnecting shows the whole conversation, including a turn that finished while you were away.
- **Reconnecting never sends input again.** Input you queued before the drop is already on the server. If a `followUp()` itself failed with a network error, read `session.state.get()` or the history before you send it again: the server may have received it.
- **The stream also ends normally** when the server shuts down or a client disposes the Session. The loop above reconnects in that case too; the next request reopens the Session from storage.
- **Wait between attempts**, and back off longer after repeated failures, so a server that is down is not flooded with requests.

**A direct run's stream**, from `agent.stream()`, cannot be reattached; the server has no route to watch a run that a Session does not own. The run itself goes on after the drop. If the conversation matters, run it in a Session. If you only need to stop it, call `agent.abort(streamId)`.

**A graph stream** cannot be reattached either, but the run is stored: read it with `getGraph(id).runs.get(runId).info()`, using the stream's `runId`.

## Suspend and resume

When a tool or a hook asks a person, the question reaches the browser with the state. Show it, and send back the answer.

A tool can pause a run to ask a person, for example to approve a refund. The run's status becomes `suspended`, and `state.interrupt` holds the question: its `id`, `payload` and the `responseJsonSchema` the answer must match. Answer it with `resume()`:

```ts
const state = await session.state.get();
if (state.status === "suspended" && state.interrupt) {
  await session.resume({ interrupt: state.interrupt, value: { approved: true } });
}
```

`resume()` returns a receipt; the rest of the turn arrives on the state stream. A direct run is answered like in core, through `generate()` or `stream()` with a `resume` input; the outcome's `interrupt` carries the `threadId` it needs:

```ts
const outcome = await agent.generate("Refund order 42.");
if (outcome.status === "suspended" && outcome.interrupt) {
  const done = await agent.generate({ resume: { interrupt: outcome.interrupt, value: { approved: true } } });
  console.log(done.status);
}
```

`stream({ resume })` returns a new state stream instead, and `generate({ recover: { threadId, streamId } })` or `stream({ recover })` continues or retries a direct run of an Agent the server registered through a Controller.

`session.recover({ streamId })` continues a turn that was cut off, for example by a server restart, and retries one that ended `failed`, for a Retry button, as long as it is still the Thread's latest work; otherwise it fails with 409 `InvalidTransition`, or 409 `AlreadyTerminal` for a turn that completed, stopped or was cancelled. It takes `{ streamId }` and the same call options as `followUp()`, so `{ limits: { maxModelAttempts: 8 } }` can raise a limit the failed turn hit; it returns a receipt and never happens by itself. See [Retry a failed execution](../agents/errors-and-retries.md#retry-a-failed-execution) and [Recover after a crash](../sessions/errors-and-retries.md#recover-an-answer).
