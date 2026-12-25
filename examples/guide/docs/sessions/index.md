---
title: Sessions overview
description: "What a Session is, how to send messages, read history, choose a model and open it again later."
---
# Sessions overview

A `Session` is one conversation, such as a chat tab, a support ticket or a background job. You send it messages and it streams the answers back. Its history lives in a `Thread`, so the Agent sees what was said earlier, and with a storage plugin the conversation survives a restart.

A direct `agent.generate()` call forgets everything when it returns. A Session keeps the history for you, queues messages that arrive while the model is still answering, remembers which model to use, and holds paused work until someone answers it. Sessions come from a [Controller](../controller.md), which you set up once per Agent.

## Quickstart

Save this as `support-chat.ts`:

```ts
import { Agent, Controller, stream, text, type Session } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const agent = new Agent({
  id: "support",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You are a friendly support agent for an online store.",
});
const controller = new Controller({ id: "support-app", agent });

// Send one message and wait until its answer has ended.
async function ask(session: Session, message: string): Promise<void> {
  const ended = new Promise<void>((resolve, reject) => {
    const off = session.subscribe(event => {
      if (event.type === stream.end) {
        off();
        if (event.payload.status === "completed") resolve();
        else reject(new Error(event.payload.error?.message ?? event.payload.status));
      }
      if (event.type === stream.error) {
        off();
        reject(new Error(event.payload.error.message));
      }
    });
  });
  await session.followUp(message);
  await ended;
  process.stdout.write("\n");
}

try {
  await controller.initialize();
  const session = await controller.createSession({
    threadId: "ticket-1042",
    scope: { userId: "customer-7" },
  });
  session.subscribe(text.delta, event => process.stdout.write(event.payload.delta));

  await ask(session, "Hi, I'm Alex. My order 42 hasn't arrived yet.");
  await ask(session, "Which order was I asking about?");

  const history = await session.thread.getHistory();
  console.log(history.items.map(message => message.role)); // ["user", "assistant", "user", "assistant"]
} finally {
  await controller.dispose();
}
```

Run it with `node --env-file=.env support-chat.ts`. The second answer names order 42, because both messages go to the Thread `ticket-1042` and the model receives the whole Thread each time.

Here is what happens:

1. `createSession({ threadId, scope })` stores a Session, creates the Thread `ticket-1042` and selects it. `scope` tags both with the customer, so this Session can only ever see that customer's Threads.
2. `session.subscribe(text.delta, ...)` prints each piece of text as it streams. A Session delivers every event of its executions to its subscribers, plus its own events such as `session.input.queued`.
3. `followUp()` appends your message to a queue and resolves with a receipt, `{ streamId, threadId }`, as soon as it is queued. It does not wait for the model.
4. The Session starts an execution for the queued message. The model answers, Beavory saves the new messages to the Thread, and `stream.end` arrives with `status: "completed"`.
5. `getHistory()` reads the Thread back from storage: two questions and two answers.

`stream.end` arrives for every answer that ends, including failed (`status: "failed"`, with `error`), stopped by a [limit](../agents/index.md#limits) (`"stopped"`) and cancelled ones (`"cancelled"`). `stream.error` only arrives when Beavory could not record the outcome, for example when the database is down. `ask()` treats anything but `"completed"` as an error.

## When to use a Session

Use a Session for anything a person or a job continues over time.

| You need | Use |
| --- | --- |
| One prompt and one answer, or you store the history yourself | `agent.generate()` directly. See [Agents](../agents/index.md) and [Continue a conversation](../agents/index.md#continue-a-conversation). |
| A conversation that remembers earlier messages: a chat tab, a support ticket, a background task | One Session per conversation |
| Several conversations at the same time | One Session each, all from one Controller. A Session runs one answer at a time. |
| A "new chat" button, or a list of past chats in one view | One Session that creates and switches between several Threads |
| Fixed steps you decide in code, such as research, then summarize, then wait for approval | A [Graph](../graph/index.md) |

## Session and Thread

The two objects split the work:

| Object | Holds | Lives |
| --- | --- | --- |
| `Session` | The selected Thread and model, the input queue, your subscribers and the latest state snapshot | The Session record (scope, metadata, selected Thread and model) is stored. The queue and subscribers are in the memory of the process that holds the handle. |
| `Thread` | The messages, checkpoints and execution records of one conversation | Entirely in storage |

A Session continues one Thread at a time, its **selected** Thread. It can create, switch to and fork others, so one Session can back a whole chat sidebar. Changing the selection is saved, so a restored Session comes back on the Thread it had selected.

A Thread does not belong to a Session. Any Session in the same scope can open it with `session.thread.switch(id)`. Avoid having two live Sessions send input to the same Thread at once. Each Session has its own queue and does not know about the other's work, so input from the second Session that starts while the first is answering fails with `stream.error` and `ThreadBusy` (or `OwnerActive` when both start at the same moment). See [Ownership and leases](../storage.md#ownership-and-leases).

You get `Thread` handles from `session.thread.create()`, `switch()`, `get()` and `fork()`. A handle reads; it does not change anything. Renaming, forking and deleting go through `session.thread`.

## Choosing between a Session, a direct call and a Graph

All three run the same Agent. They differ in who keeps the history and who decides what happens next:

| | `agent.generate()` | Session | [Graph](../graph/index.md) |
| --- | --- | --- | --- |
| Who keeps the history | You, by passing earlier messages | The Session's Thread | The graph's state object |
| Who decides the next step | The model, within one execution | The model; the user sends the next message | Your code: nodes and routes |
| Messages that arrive while busy | Start an unrelated execution | Queue in order | Not applicable |
| Needs a Controller | No | Yes | No; nodes call Agents |
| Survives a restart | No | With a storage plugin | With a graph store |
| Pause for a person | `agent.generate({ resume })` in the same process | `session.resume()`, from any process with storage | A node waits for input |
| Typical use | A script, a classifier, one request in a handler | A chat, a support ticket, a long-running task a user follows | Research, then summarize, then approve |

You can mix them: a Graph node can call `agent.generate()` on an Agent that also serves Sessions through its Controller.

## Session model

Each Session remembers its own selected model, starting with the Agent's model or the `model` you pass to `createSession()`. Changing it affects only this Session and only future input:

```ts
console.log(session.model.get());  // "openai/gpt-4.1": providerId/modelId
console.log(session.model.name()); // "gpt-4.1"
console.log(session.model.list().map(model => model.id)); // the selected model, then the others on its connection
console.log(session.model.info().options);                // options stored with the selection

await session.model.switch("gpt-4.1-mini");     // same provider and connection
await session.model.setEffort("low");           // provider-specific effort mapping
```

- A bare model ID keeps the current provider, connection and credentials. A full `providerId/modelId` from `model.list()` switches to another registered provider.
- `switch(model, modelOptions)` applies the destination's default options plus yours, replacing overrides from earlier switches. Connection settings such as `apiKey` are not allowed and throw `UnsupportedOption`.
- `setEffort(level)` maps a level such as `"low"` or `"high"` to the provider's options. A provider without an effort mapping throws `UnsupportedOption`.
- The selection is saved with the Session, so a restored Session keeps it. Input already queued keeps the model it was queued with, and a paused answer resumes with the model it started with unless you pass `model` to `resume()`.
- A switch that changes nothing does nothing. A real change emits `session.model.changed`, and a `session.model.before-change` hook can veto it with `OperationDenied`, for example to keep free-tier users off an expensive model.

To use another model for a single call without changing the Session, call the Agent directly; see [Change the model for one call](../agents/index.md#change-the-model-for-one-call).

## Users and scopes

When many people use the same Agent, one user must not see another's conversations. A scope marks who a Session belongs to.

A scope tags a Session, and every Thread it creates, with fields such as the user or organization:

```ts
const session = await controller.createSession({ scope: { orgId: "acme", userId: "user-17" } });
await session.thread.create();

console.log(session.scope()); // { orgId: "acme", userId: "user-17" }
```

Every Thread operation of the Session is filtered by its scope: `list()` only returns matching Threads, and `switch()`, `get()` and `getHistory()` do not see others. `controller.getSession(id, { scope })` returns `null` for a Session outside the scope you pass. Scope values must be strings, finite numbers or booleans.

A scope is a filter, not access control. Beavory trusts the scope you give it, so derive it from your authenticated user, never from user input. On `@beavory/server`, the `scope` function of your [auth options](../server/auth.md) does this for each request. [Serve many users](../controller.md#users-and-processes) covers the patterns.

## Restore after a restart

With a storage plugin, a conversation outlives the process that started it. You need its Session ID to open it again.

### Open a stored Session

Keep the ID, for example in your user's cookie or your own database, and restore it:

```ts
import { text } from "@beavory/core";

const session = await controller.getSession(savedSessionId, { scope: { userId: "customer-7" } });
if (!session) throw new Error("Conversation not found");

session.subscribe(text.delta, event => process.stdout.write(event.payload.delta)); // subscribe again
console.log(session.thread.getId(), session.model.get(), session.state.get().status);
```

The restored Session has its scope, metadata, selected Thread and model. Its snapshot is rebuilt from storage, with `status: "idle"` if nothing was in progress, or `"failed"` if the last answer failed and nothing ran after it. What is not restored: your subscribers (subscribe again) and input that was queued but not started (it was in memory).

A restored Session never continues unfinished work by itself. If the process stopped while an answer was paused for approval, `session.state.get().interrupt` holds the question; answer it with `resume()`. If it stopped in the middle of an answer, the Thread still shows that answer as active, and new input waits in the queue until you `recover()` or `abort()` it. [The table below](#what-must-match-and-what-to-do-next) lists each case, and [Storage](../../integrations/storage.md) has a complete restore example.

### What must match, and what to do next

To restore a Session in a new process, three things must match the process that created it:

- **The same storage.** Build the Controller with the same storage plugin and database. With the default in-memory backend, nothing survives.
- **The same Agent `id`.** A stored Session belongs to one Agent. Restoring it with an Agent that has another `id` throws `SessionAgentMismatch`.
- **The same model connection.** Beavory stores which connection a Session's model uses, so a restored conversation does not move to other credentials or another endpoint by accident. `OpenAIChat` generates a random `connectionId` per instance unless you set one, so set a fixed, non-secret `connectionId`, as in [Wait across a restart](suspend-and-resume.md#wait-across-a-restart). Otherwise `getSession()` throws `ModelContextIncompatible`.

`controller.getSession(id, { scope })` then returns the Session with its selected Thread and model. Unfinished work does not continue by itself. Check what is waiting and decide:

| `session.state.get()` after restore | What happened | What to do |
| --- | --- | --- |
| `status: "idle"` | Nothing was running. | Send new input with `followUp()`. |
| `status: "failed"` with a `streamId` and an `error` | The last answer failed and nothing ran on the Thread after it. Once anything else runs, a restore shows `"idle"`; a cancelled or completed answer always restores as `"idle"`. | `session.recover({ streamId })` to [retry it](errors-and-retries.md#retry-the-answer), or send new input with `followUp()` |
| `status: "suspended"` with an `interrupt` | A tool or hook paused for input. | `session.resume({ interrupt, value })` |
| Another status, such as `"running"` | The process stopped while the answer was running. The status is the last one saved. | `session.recover({ streamId })`, or `session.abort()` to drop the answer |

Until you resume, recover or abort, new `followUp()` input on that Thread is accepted but waits in the queue. That way a new message never starts on top of a half-finished answer.

## Stop and close

Stopping an answer and closing a Session are two different things: the first ends the work, the second only lets go of the handle.

```ts
await session.abort({ reason: "user pressed stop" }); // cancel the current answer
await session.dispose();                  // close this Session handle
```

`abort({ reason })` cancels the running or paused answer on the selected Thread and resolves once the cancellation is stored; it rejects with the error when the end could not be stored, such as `StorageUnavailable`, or `OwnershipLost` when another process took the Thread over. An abort that arrives while one of the answer's awaited hooks is running, or that such a hook awaits, resolves once the cancel is accepted, not stored, because the answer cannot end until that hook returns. Handlers of per-delta events count: with a plugin that does I/O on `text.delta` or `reasoning.delta`, such as a logging or tracing plugin, an abort during model streaming often resolves before the cancellation is stored. The answer ends with `stream.end`, `status: "cancelled"` and your `reason` (default `"Cancelled"`), also when the answer completes before the abort reaches it: input queued before the answer ends is discarded with `cause: "cancelled"`, and input you send after `await session.abort()` runs. A tool call that was running gets a result telling the model it was cancelled, so the next answer sees a consistent history. When nothing is active, `abort()` does nothing.

`dispose()` closes the handle: it discards queued input, emits `session.closed` and removes your subscribers. The stored Session and its Threads stay, so you can restore it later. It throws `SessionBusy` while an answer is running, so call `abort()` first; a paused answer does not block it. After `dispose()`, every method throws `Disposed`. `controller.dispose()` closes every live Session for you.

Executions that a Session started are cancelled with `session.abort()`. `agent.abort(streamId)` is for executions you started directly on the Agent.

## In this section

| Page | What it covers |
| --- | --- |
| [Messages and history](messages.md) | Send messages, queue them while the Agent is busy, and read the conversation back. |
| [Streaming](streaming.md) | Show the answers of a conversation as they are written, from events or from the Session's state. |
| [Structured output](structured-output.md) | Get typed JSON from one message of a conversation. |
| [Signals](signals.md) | Give the answer that is being written new information. |
| [Threads and forks](threads.md) | Keep several conversations, switch between them, and fork one to try again. |
| [Suspend and resume](suspend-and-resume.md) | Pause an answer to ask a person, and continue it later, even after a restart. |
| [Errors and recovery](errors-and-retries.md) | Show a failure, retry the answer, and continue it after a crash. |

## Related

| Goal | Start here |
| --- | --- |
| Render answers as they stream, or from snapshots | [Streaming](../agents/streaming.md) |
| Write a tool that asks for approval | [Tools](../agents/tools.md) |
| Understand what is saved | [Storage overview](../storage.md) |
| Keep Sessions in a database | [Storage](../../integrations/storage.md) |
| Set up plugins and storage, serve many users | [Controller](../controller.md) |
| Hold a conversation from a browser over HTTP | [Server](../server/index.md#add-sessions-with-a-controller) and [Client](../client/index.md) |
| Read checkpoints and execution records of a Thread | [Thread reference](../../reference/thread.md) |

Every method and error is in the [Session reference](../../reference/session.md).
