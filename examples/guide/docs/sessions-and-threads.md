---
title: Sessions and threads
description: What a Session and a Thread are, a support chat that remembers earlier messages, sending and queueing messages, reading history and snapshots, switching and forking threads, models, scopes, restoring after a restart, pausing, aborting, and when to use a Session instead of a direct call or a Graph.
---

# Sessions and threads

A `Session` is one conversation, such as a chat tab, a support ticket or a background job. You send it messages and it streams the answers back. Its history lives in a `Thread`, so the Agent sees what was said earlier, and with a storage plugin the conversation survives a restart.

A direct `agent.generate()` call forgets everything when it returns. A Session keeps the history for you, queues messages that arrive while the model is still answering, remembers which model to use, and holds paused work until someone answers it. Sessions come from a [Controller](controller.md), which you set up once per Agent.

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

`stream.end` arrives for every answer that ends, including failed (`status: "failed"`, with `error`), stopped by a [limit](executions.md) (`"stopped"`) and cancelled ones (`"cancelled"`). `stream.error` only arrives when Beavory could not record the outcome, for example when the database is down. `ask()` treats anything but `"completed"` as an error.

## When to use a Session

Use a Session for anything a person or a job continues over time.

| You need | Use |
| --- | --- |
| One prompt and one answer, or you store the history yourself | `agent.generate()` directly. See [Agents](agents.md) and [Continue a conversation](executions.md). |
| A conversation that remembers earlier messages: a chat tab, a support ticket, a background task | One Session per conversation |
| Several conversations at the same time | One Session each, all from one Controller. A Session runs one answer at a time. |
| A "new chat" button, or a list of past chats in one view | One Session that creates and switches between several Threads |
| Fixed steps you decide in code, such as research, then summarize, then wait for approval | A [Graph](graph.md) |

## Session and Thread

The two objects split the work:

| Object | Holds | Lives |
| --- | --- | --- |
| `Session` | The selected Thread and model, the input queue, your subscribers and the latest state snapshot | The Session record (scope, metadata, selected Thread and model) is stored. The queue and subscribers are in the memory of the process that holds the handle. |
| `Thread` | The messages, checkpoints and execution records of one conversation | Entirely in storage |

A Session continues one Thread at a time, its **selected** Thread. It can create, switch to and fork others, so one Session can back a whole chat sidebar. Changing the selection is saved, so a restored Session comes back on the Thread it had selected.

A Thread does not belong to a Session. Any Session in the same scope can open it with `session.thread.switch(id)`. Avoid having two live Sessions send input to the same Thread at once. Each Session has its own queue and does not know about the other's work, so input from the second Session that starts while the first is answering fails with `stream.error` and `ThreadBusy` (or `OwnerActive` when both start at the same moment). See [Ownership and leases](state-and-checkpoints.md#ownership-and-leases).

You get `Thread` handles from `session.thread.create()`, `switch()`, `get()` and `fork()`. A handle reads; it does not change anything. Renaming, forking and deleting go through `session.thread`.

## Send messages

`followUp()` takes a string, a message such as `new HumanMessage(...)`, or an array of messages:

```ts
import { HumanMessage } from "@beavory/core";

await session.followUp("Where is my order?");
await session.followUp(new HumanMessage([
  { type: "text", text: "Here is the photo of the damaged box." },
  { type: "image", mediaType: "image/jpeg", data: photoBase64 },
]));

declare const photoBase64: string;
```

Content parts are in the [Messages reference](../reference/messages.md).

`followUp()` returns a receipt `{ streamId, threadId }`. The stream id is reserved when the input is queued, so you can match the receipt to its `stream.started` and `stream.end` events and read the stored result later with `thread.getStream(receipt.streamId)`. When the answer ends, the last `session.state.get()` carries the same `status`, `reason`, `usage`, `interrupt` and `error` as `agent.generate()` would return.

A second argument takes the same call options as `agent.generate()`, except `id` and `scope`, which the Session owns:

```ts
const controller = new AbortController();
const receipt = await session.followUp("Summarize this ticket.", {
  model: "gpt-5-mini",              // this follow-up only; session.model stays as selected
  modelOptions: { temperature: 0 }, // merged over the selected model's options
  context: { tenant: "acme" },      // passed to hooks as context
  limits: { maxTurns: 4 },
  signal: controller.signal,
});
```

`model` takes an id like `session.model.switch()` does, or a model object. Aborting `signal` while the input waits in the queue drops it with a `session.input.discarded` event whose `cause` is `"cancelled"`. Once it runs, aborting cancels that answer with the signal's reason, and input queued behind it still runs: a call's signal stops only its own work. `session.abort()` cancels the answer and discards the whole queue.

### Queueing while busy

You can call `followUp()` at any time, even while an answer is running. Each call adds one entry to the Session's queue, and entries run one after another, in order:

```ts
session.subscribe(event => {
  if (event.type === "session.input.queued") console.log("queued", event.payload.receipt.streamId);
  if (event.type === "session.input.discarded") console.log("dropped", event.payload.receipt.streamId, event.payload.cause);
});

await session.followUp("Summarize ticket 1042.");
await session.followUp("Then draft a reply to the customer."); // waits for the first answer
console.log(session.queue.count()); // 1: the second message is still waiting
```

- **Each entry keeps the model that was selected when you queued it.** Switching the model afterwards affects only later input.
- **A failed, stopped or cancelled answer drops what waits behind it.** Every waiting entry is discarded with a `session.input.discarded` event whose `cause` is the status, such as `"failed"`. An answer cancelled through its own call's `signal` is the exception: the entries behind it still run. The follow-ups were written for an answer that did not happen, so Beavory does not run them against a different history. Show the user that the message was not sent, and let them send it again.
- **A paused answer holds the queue.** While an execution waits for [input from a person](#pause-for-input-inside-a-session), queued messages wait too, and run after it completes, also when another Session of the same Controller answered it. Messages in another Session that opened the Thread during the pause wait the same way, and run once the answer has ended.
- **The queue lives in memory.** Input that has not started yet is lost if the process stops. Once an entry starts, its message is in the Thread.
- **The queue is bounded.** It holds at most 100 entries and 4 MiB per Session. Beyond that, `followUp()` throws `InputQueueFull`.

`session.isIdle()` is `true` when nothing is running, queued or being admitted. An answer paused for input counts as idle. `session.queue.count()` and `session.queue.isEmpty()` read the queue length, and `session.state.get().queuedInputs` carries the same number into your UI.

`followUp()` throws instead of queueing in four cases: `ThreadNotSelected` when the Session has no Thread yet, `SessionBusy` while a Thread or model operation is pending (await it first), `Cancelled` when its `signal` is already aborted, and `Disposed` after the Session is closed.

### Send information to a running answer

`followUp()` starts a new answer after the current one. To add information to the answer that is running now, such as "the build finished" while the Agent waits on CI, send a signal to the Thread instead:

```ts
await session.sendSignal({ content: "The CI checks have passed." });
```

The model sees the signal as a user message before its next request. If the Thread is idle, the signal starts a new answer, like `followUp()`. `session.sendSignal()` targets the selected Thread and throws `ThreadNotSelected` without one; it is the same as `agent.sendSignal({ threadId })`, which needs a live Session that has that Thread selected. [Control executions](executions.md) explains signals.

## Read history and state

There are two ways to read a conversation, for two different jobs.

**`session.thread.getHistory()`** reads committed messages from storage. Use it to load a conversation into a page, export it, or check what the model saw:

```ts
const page = await session.thread.getHistory({ limit: 20 });
for (const message of page.items) console.log(message.role, message.content);
if (page.nextCursor) {
  const older = await session.thread.getHistory({ limit: 20, cursor: page.nextCursor });
}
```

The first page holds the newest messages, in conversation order; `nextCursor` walks back to older ones and is `null` on the last page. Pass `threadId` to read another Thread in scope without selecting it, or `atCheckpointId` to read the history as it was at an earlier [checkpoint](state-and-checkpoints.md). Items are [`Message`](../reference/messages.md) instances, including tool calls and tool results.

**`session.state.get()`** returns a snapshot built for rendering. It never reads storage: the Session builds it once when you create, restore or switch, then updates it from events. Each update is also sent as a `state.changed` event:

```ts
import { stateChanged } from "@beavory/core";

session.subscribe(stateChanged, event => {
  const { status, messages, currentMessage, tools, interrupt, queuedInputs, error } = event.payload.state;
  render({ status, messages, currentMessage, tools, interrupt, queuedInputs, error });
});
declare function render(view: object): void;
```

| Field | What it holds |
| --- | --- |
| `status` | `"idle"` before the first answer, and after a restore or switch when nothing is in progress on the Thread, `"running"` while an answer streams, then that answer's final status, such as `"completed"` or `"suspended"`. A restore or switch shows `"failed"`, with that answer's `streamId`, `error`, `reason` and `usage`, while a failed answer is still the Thread's latest work and can be [retried](executions.md#retry-a-failed-execution). `"closed"` after the Session is disposed. |
| `messages` | Every message of the Thread, plus the one being streamed, in order |
| `currentMessage` | The assistant message being streamed, or `null` |
| `tools` | Tool calls of the current answer with their status, progress and result |
| `interrupt` | The pending question while an answer is paused, or `null` |
| `usage` | Token usage of the current answer, updated after each model request |
| `reason` | Why the last answer stopped, failed or paused, or `null` |
| `threadId`, `streamId` | The Thread and the answer the snapshot shows |
| `queuedInputs` | How many messages wait in the queue |
| `error` | The last answer's error, or `null` |

Render from the snapshot when your UI shows a whole conversation, and from individual events when you only print text. [Streaming](streaming.md) compares the two.

## Start, switch and fork threads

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
- **`fork()`** copies a Thread so you can try another direction without changing the original. It does not select the copy; call `switch()` for that. By default it copies the current state; pass `atMessageId` or `atCheckpointId` to fork from an earlier point. [Fork a conversation](state-and-checkpoints.md#fork-a-conversation) explains what a fork copies.
- **`delete()`** soft-deletes a Thread: it disappears from lists and reads, and if it was selected the Session has no Thread until you create or switch. **`purge()`** removes a soft-deleted Thread and its records for good; on a Thread that was not deleted first it throws `ThreadNotDeleted`.
- **`get(id)`** returns a handle without selecting the Thread, and `getId()` returns the selected Thread's ID, or `null`.

Thread and model operations run one at a time per Session. Await each one; starting another, or calling `followUp()`, while one is pending throws `SessionBusy`:

```ts
await session.thread.switch("ticket-1042"); // await it...
await session.followUp("Any news?");        // ...before sending input
```

Plugins can veto a switch, fork, rename or delete with the `session.thread.before-switch` and `thread.before-*` gates; the operation then rejects with `OperationDenied`. See [Plugins and hooks](../plugins/plugins-and-hooks.md).

## Choose the model for a session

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

To use another model for a single call without changing the Session, call the Agent directly; see [Control executions](executions.md).

## Scopes and users

A scope tags a Session, and every Thread it creates, with fields such as the user or organization:

```ts
const session = await controller.createSession({ scope: { orgId: "acme", userId: "user-17" } });
await session.thread.create();

console.log(session.scope()); // { orgId: "acme", userId: "user-17" }
```

Every Thread operation of the Session is filtered by its scope: `list()` only returns matching Threads, and `switch()`, `get()` and `getHistory()` do not see others. `controller.getSession(id, { scope })` returns `null` for a Session outside the scope you pass. Scope values must be strings, finite numbers or booleans.

A scope is a filter, not access control. Beavory trusts the scope you give it, so derive it from your authenticated user, never from user input. On `@beavory/server`, the `scope` function of your [auth options](server/auth.md) does this for each request. [Controller: serve many users](controller.md#serve-many-users) covers the patterns.

## Restore a Session after a restart

With a storage plugin, a Session outlives the process. Keep its ID, for example in your user's cookie or your own database, and restore it:

```ts
import { text } from "@beavory/core";

const session = await controller.getSession(savedSessionId, { scope: { userId: "customer-7" } });
if (!session) throw new Error("Conversation not found");

session.subscribe(text.delta, event => process.stdout.write(event.payload.delta)); // subscribe again
console.log(session.thread.getId(), session.model.get(), session.state.get().status);
```

The restored Session has its scope, metadata, selected Thread and model. Its snapshot is rebuilt from storage, with `status: "idle"` if nothing was in progress, or `"failed"` if the last answer failed and nothing ran after it. What is not restored: your subscribers (subscribe again) and input that was queued but not started (it was in memory).

A restored Session never continues unfinished work by itself. If the process stopped while an answer was paused for approval, `session.state.get().interrupt` holds the question; answer it with `resume()`. If it stopped in the middle of an answer, the Thread still shows that answer as active, and new input waits in the queue until you `recover()` or `abort()` it. [State and checkpoints](state-and-checkpoints.md#restore-a-session-after-a-restart) walks through each case, and [Storage](../integrations/storage.md) has a complete restore example.

## Pause for input inside a Session

A tool can stop and ask a person before it continues, for example to approve a payment. A plugin hook can do the same, for example before any tool that deletes data. In both cases the answer **suspends**: Beavory saves where it stands and emits `stream.suspended` with the question.

```ts
import { stream } from "@beavory/core";

session.subscribe(stream.suspended, event => {
  const { id, payload } = event.payload.interrupt!; // always set while suspended
  showApprovalDialog(id, payload); // for example { question: "Publish r-1?" }
});

// Later, when the person answers, maybe in another request:
const interrupt = session.state.get().interrupt;
if (interrupt?.definitionId === "publish_report") await session.resume({ interrupt, value: true });

declare function showApprovalDialog(id: string, payload: unknown): void;
```

- `resume()` takes the interrupt record, from the state, the event or `thread.getInterrupt(id)`, and its type pairs each interrupt with its answer: narrowing by `definitionId` (the tool's alias, or the interruption's id) makes `value` the input of that `responseSchema`. See [Types from your Agent](../reference/agent.md#types-from-your-agent).

- `session.state.get().interrupt` holds the pending question too, so a UI rendering from snapshots shows it without listening for the event.
- `resume()` checks the answer against the tool's `responseSchema` (or the hook's interruption schema). An invalid answer rejects with `InvalidData` and the question stays pending, so the person can try again. Answering the same question twice throws `AlreadyResumed`.
- `resume()` takes the same call options as `followUp()`; `model` and `modelOptions` apply to the rest of this execution, and given `modelOptions` are merged over the stored ones. `recover({ streamId })` takes them too.
- `resume()` resolves once the answer is accepted. The rest of the execution arrives as events on your subscribers, ending with `stream.end`.
- While suspended, the Session counts as idle: you can switch Threads, and queued input waits until the paused answer finishes. `dispose()` is allowed and leaves the question pending in storage.
- The pause survives a restart with storage. A user can approve tomorrow, from another process.

[Tools: ask the user before continuing](tools.md) shows how to write a tool that asks, and [Plugins and hooks](../plugins/plugins-and-hooks.md) how a hook pauses.

## Stop an answer and close a Session

```ts
await session.abort({ reason: "user pressed stop" }); // cancel the current answer
await session.dispose();                  // close this Session handle
```

`abort({ reason })` cancels the running or paused answer on the selected Thread and resolves once the cancellation is stored; it rejects with the error when the end could not be stored, such as `StorageUnavailable`, or `OwnershipLost` when another process took the Thread over. An abort that arrives while one of the answer's awaited hooks is running, or that such a hook awaits, resolves once the cancel is accepted, not stored, because the answer cannot end until that hook returns. Handlers of per-delta events count: with a plugin that does I/O on `text.delta` or `reasoning.delta`, such as a logging or tracing plugin, an abort during model streaming often resolves before the cancellation is stored. The answer ends with `stream.end`, `status: "cancelled"` and your `reason` (default `"Cancelled"`), also when the answer completes before the abort reaches it: input queued before the answer ends is discarded with `cause: "cancelled"`, and input you send after `await session.abort()` runs. A tool call that was running gets a result telling the model it was cancelled, so the next answer sees a consistent history. When nothing is active, `abort()` does nothing.

`dispose()` closes the handle: it discards queued input, emits `session.closed` and removes your subscribers. The stored Session and its Threads stay, so you can restore it later. It throws `SessionBusy` while an answer is running, so call `abort()` first; a paused answer does not block it. After `dispose()`, every method throws `Disposed`. `controller.dispose()` closes every live Session for you.

Executions that a Session started are cancelled with `session.abort()`. `agent.abort(streamId)` is for executions you started directly on the Agent.

## Choosing between a Session, a direct call and a Graph

All three run the same Agent. They differ in who keeps the history and who decides what happens next:

| | `agent.generate()` | Session | [Graph](graph.md) |
| --- | --- | --- | --- |
| Who keeps the history | You, by passing earlier messages | The Session's Thread | The graph's state object |
| Who decides the next step | The model, within one execution | The model; the user sends the next message | Your code: nodes and routes |
| Messages that arrive while busy | Start an unrelated execution | Queue in order | Not applicable |
| Needs a Controller | No | Yes | No; nodes call Agents |
| Survives a restart | No | With a storage plugin | With a graph store |
| Pause for a person | `agent.generate({ resume })` in the same process | `session.resume()`, from any process with storage | A node waits for input |
| Typical use | A script, a classifier, one request in a handler | A chat, a support ticket, a long-running task a user follows | Research, then summarize, then approve |

You can mix them: a Graph node can call `agent.generate()` on an Agent that also serves Sessions through its Controller.

## Related

| Goal | Start here |
| --- | --- |
| Render answers as they stream, or from snapshots | [Streaming](streaming.md) |
| Write a tool that asks for approval | [Tools](tools.md) |
| Understand what is saved, and resume or recover after a restart | [State and checkpoints](state-and-checkpoints.md) |
| Keep Sessions in a database | [Storage](../integrations/storage.md) |
| Set up plugins and storage, serve many users | [Controller](controller.md) |
| Hold a conversation from a browser over HTTP | [Server](server/index.md#add-sessions-with-a-controller) and [Client](client.md) |
| Read checkpoints and execution records of a Thread | [Thread reference](../reference/thread.md) |

Every method and error is in the [Session reference](../reference/session.md).
