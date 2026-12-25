---
title: State and checkpoints
description: What Beavory saves while an agent runs, how checkpoints let an answer pause, survive a restart and recover from a crash, how leases keep one writer per Thread, how plugins keep state, and what each storage backend guarantees.
---

# State and checkpoints

Beavory saves a conversation's progress while it runs. Each save is a **checkpoint**: a snapshot of the Thread's messages, plugin state and, while an answer is running, exactly where that answer stands. Checkpoints are written at the points a recovery needs, such as before each model call and after a tool returns, and each one replaces the previous one as the Thread's current state in a single atomic step.

Because of checkpoints, an answer can wait days for a person's approval, continue after your process restarts, be recovered after a crash, or be forked to try another direction. By default checkpoints live in memory and disappear with the process; add a storage plugin to the [Controller](controller.md) and they survive restarts. This page explains what is saved, how to continue unfinished work, and the guarantees and limits you need to know before you rely on it.

## Quickstart: resume after a restart

This script asks for approval before it publishes a report, then exits. A second run, in a new process, answers the question and the same answer continues. Save it as `approve.ts`:

```ts
import { Agent, Controller, stream, text } from "@beavory/core";
import { defineTool } from "@beavory/core/tool";
import { LibsqlStoragePlugin } from "@beavory/libsql";
import { OpenAIChat } from "@beavory/openai";
import Database from "libsql";
import { z } from "zod";

const publishReport = defineTool({
  name: "publish_report",
  description: "Publish a report. Asks the user for approval first.",
  inputSchema: z.object({ reportId: z.string() }),
  payloadSchema: z.object({ question: z.string() }),
  responseSchema: z.boolean(),
  execute: ({ reportId }, context) => context.suspend({ question: `Publish ${reportId}?` }),
  resume: (approved, { reportId }) => (approved ? `Published ${reportId}.` : "The user declined."),
});

const agent = new Agent({
  id: "publisher",
  model: new OpenAIChat({
    connectionId: "primary-openai", // must stay the same across restarts
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
  tools: { publish_report: publishReport },
});
const database = new Database("./state.db");
const controller = new Controller({
  id: "publisher-app",
  agent,
  plugins: [new LibsqlStoragePlugin({ database })],
});

const [savedSessionId, answer] = process.argv.slice(2);
try {
  await controller.initialize();
  const session = savedSessionId
    ? await controller.getSession(savedSessionId)
    : await controller.createSession();
  if (!session) throw new Error("Session not found");
  if (!session.thread.getId()) await session.thread.create();

  const settled = new Promise<void>(resolve => {
    session.subscribe(event => {
      if (event.type === text.delta) process.stdout.write(event.payload.delta);
      if (event.type === stream.suspended) {
        console.log("\nWaiting for approval:", event.payload.interrupt?.payload);
        console.log(`Answer with: node --env-file=.env approve.ts ${session.id} yes`);
        resolve();
      }
      if (event.type === stream.end || event.type === stream.error) resolve();
    });
  });

  const pending = session.state.get().interrupt; // restored from storage
  if (pending) await session.resume({ interrupt: pending, value: answer === "yes" });
  else await session.followUp("Publish report r-1.");
  await settled;
} finally {
  await controller.dispose();
  database.close();
}
```

Run it twice:

```sh
node --env-file=.env approve.ts
node --env-file=.env approve.ts SESSION_ID yes
```

Here is what happens across the two processes:

1. **First run.** The model calls `publish_report`. The tool's `execute()` returns `context.suspend(...)` instead of a result. Beavory writes a checkpoint with cause `Suspended` that records the pending tool call and the question, emits `stream.suspended`, and the script prints the Session ID and exits. `dispose()` leaves the paused answer in the database.
2. **Second run.** `getSession(id)` restores the Session with its selected Thread. Its snapshot is rebuilt from the database, so `session.state.get().interrupt` holds the question, `{ question: "Publish r-1?" }`.
3. `resume({ interrupt, value: true })` checks `true` against `responseSchema`, marks the question answered and writes a `Resumed` checkpoint. The tool's `resume()` runs with the answer and the original input; `execute()` does not run again.
4. The model receives `Published r-1.` as the tool result and writes its final reply, which streams to the terminal and ends with `stream.end`.

The history now holds four messages: your request, the assistant's tool call, the tool result, and the final answer.

The second run works because three things are the same as in the first: the database, the Agent `id` and the model's `connectionId`. [Restore a Session after a restart](#restore-a-session-after-a-restart) explains why each matters.

## When you need to think about state

Most of the time checkpoints work without your involvement. These are the situations where you decide what happens:

| Situation | What Beavory does | What you do |
| --- | --- | --- |
| A tool or hook asks a person for input | Saves the question and pauses | Call `session.resume()` with the answer, now or after a restart |
| Your process restarts between conversations | Nothing; the conversations are in storage | Restore Sessions with `controller.getSession()` |
| Your process crashes while an answer is running | Leaves the answer marked active in the Thread | Call `session.recover()` or `session.abort()`, or for a direct call `agent.generate({ recover })` or `agent.abort()` |
| An answer fails, for example on a provider rate limit | Ends it as `failed` and keeps its input in the Thread | Call `session.recover()` to [retry it](executions.md#retry-a-failed-execution), or send new input |
| The crash happened while waiting for the model | Refuses to guess whether the provider finished | Register a `model.recover` hook, or abort |
| The crash happened while a tool was running | Refuses to guess whether the tool's action happened | Give the tool a `recovery`, or accept `ToolOutcomeUnknown` |
| Two processes write the same Thread | Lets one hold a lease; the other gets `OwnerActive` | Route a conversation to one process, or retry later |
| You want to try another direction | Copies the Thread at a checkpoint | Call `session.thread.fork()` |

## What is saved

| Saved | Read it with |
| --- | --- |
| Messages, including tool calls and tool results | `session.thread.getHistory()` |
| Checkpoints: one at each point a recovery needs, with where a running answer stands | `thread.listCheckpoints()`, `thread.getCheckpoint(id)`, `thread.snapshot()` |
| Execution records: each answer (a **Stream**), its turns, model attempts and tool executions, with status, timing, usage and errors | `thread.listStreams()`, `listTurns()`, `listModelAttempts()`, `listToolExecutions()` |
| Pending and answered questions from paused tools or hooks | `session.state.get().interrupt`, `thread.listInterrupts()` |
| The Session: its scope, metadata, selected Thread and model | `controller.listSessions()`, `controller.getSession()` |
| [Plugin state](#plugin-state) | The plugin's hooks, or `thread.snapshot()` |
| [Independent records](#store-independent-records) | `storage.records` |

Some things are **not** saved:

- **Input queued with `followUp()` that has not started yet.** It lives in the Session's memory, and a crash loses it. Once an answer starts, its input message is in the first checkpoint.
- **`session.state.get()` snapshots and `state.changed` events.** They are built from events for rendering. A restored Session rebuilds its snapshot once from storage.
- **Your `subscribe()` observers.** Subscribe again after you restore a Session.
- **Text while it streams.** A reply is saved when the model finishes it. A crash in the middle of a reply loses the partial text; see [Recover after a crash](#recover-after-a-crash).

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

Every list returns `{ items, nextCursor }`, 50 items by default and at most 200 per page; pass `nextCursor` back as `cursor` for the next page. The four execution lists take a `status`, such as `"failed"`, applied before paging. `snapshot()` returns the current checkpoint plus `activeStreamId`, the answer that is running, paused or left unfinished (otherwise `null`), and `usage`, the token totals of every model call in the Thread. [Storage](../integrations/storage.md#read-stored-data) shows more queries.

## What a checkpoint holds while an answer runs

A checkpoint also records where the running answer is. That includes the `context` passed to `generate()` or `followUp()`, after the Agent's `contextSchema` has checked it. It lets a resume or recovery, even after a restart, continue with the same context. Every checkpoint the answer writes stores it, and those checkpoints stay in the Thread's history after the answer ends: `thread.listCheckpoints()`, `thread.getCheckpoint(id)` and the HTTP checkpoint routes return them until the Thread is deleted, and the database keeps them until you [`purge()`](#what-each-backend-guarantees) it. Only the `Terminal` checkpoint, which becomes the current one, has `execution: null`. It is stored as plain data: do not put secrets or data you must not keep in it.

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

This is how an Agent in a [Controller](controller.md) works, with or without a Session. A standalone Agent has no storage to recover from, so it does not write its steps. It writes a checkpoint when it pauses, which holds everything up to that point, and then one for each answer, for a signal sent while it waits, and for the end. An execution that never pauses writes none and sends no `checkpoint.committed`.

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

## Restore a Session after a restart

To restore a Session in a new process, three things must match the process that created it:

- **The same storage.** Build the Controller with the same storage plugin and database. With the default in-memory backend, nothing survives.
- **The same Agent `id`.** A stored Session belongs to one Agent. Restoring it with an Agent that has another `id` throws `SessionAgentMismatch`.
- **The same model connection.** Beavory stores which connection a Session's model uses, so a restored conversation does not move to other credentials or another endpoint by accident. `OpenAIChat` generates a random `connectionId` per instance unless you set one, so set a fixed, non-secret `connectionId`, as the quickstart does. Otherwise `getSession()` throws `ModelContextIncompatible`.

`controller.getSession(id, { scope })` then returns the Session with its selected Thread and model. Unfinished work does not continue by itself. Check what is waiting and decide:

| `session.state.get()` after restore | What happened | What to do |
| --- | --- | --- |
| `status: "idle"` | Nothing was running. | Send new input with `followUp()`. |
| `status: "failed"` with a `streamId` and an `error` | The last answer failed and nothing ran on the Thread after it. Once anything else runs, a restore shows `"idle"`; a cancelled or completed answer always restores as `"idle"`. | `session.recover({ streamId })` to [retry it](executions.md#retry-a-failed-execution), or send new input with `followUp()` |
| `status: "suspended"` with an `interrupt` | A tool or hook paused for input. | `session.resume({ interrupt, value })` |
| Another status, such as `"running"` | The process stopped while the answer was running. The status is the last one saved. | `session.recover({ streamId })`, or `session.abort()` to drop the answer |

Until you resume, recover or abort, new `followUp()` input on that Thread is accepted but waits in the queue. That way a new message never starts on top of a half-finished answer.

## Resume a paused answer

A tool pauses by returning `context.suspend(payload)`. A plugin hook pauses by returning a `suspend` decision built with `context.suspend(interruption, payload)`. Either way Beavory records the question as an **interrupt**, writes a `Suspended` checkpoint, emits `stream.suspended` with the interrupt, and releases the Thread. Nothing runs while it waits, and nothing holds the Thread, so the answer can come from any process at any time.

Answer it with:

```ts
await session.resume({ interrupt: session.state.get().interrupt!, value: true });
```

- **The answer is validated.** For a tool, `value` is parsed with its `responseSchema`; for a hook, with the interruption's `responseSchema`. An invalid answer rejects with `InvalidData`, and the question stays pending so the person can try again. The pending interrupt's `responseJsonSchema` field holds the JSON Schema of the expected answer, so a client can build a form from it.
- **Each question is answered once.** A second `resume()` for the same interrupt throws `AlreadyResumed`.
- **The answer continues the same execution.** For a tool, `resume()` runs with the answer and the original input, and its return value becomes the tool result. For a hook, the interruption's `resolve()` turns the answer into the decision the hook would have returned, and the remaining hooks run. The model and options are the ones the answer started with, unless you pass `model` to `resume()`.
- **`resume()` resolves once the answer is admitted.** The rest arrives as events on your subscribers, ending with `stream.end`. Until it resolves, the Session treats it like a Thread operation: `followUp()` and other operations throw `SessionBusy`, so await it first. The same holds for `recover()`.
- **Decline by answering, or cancel.** A tool's `resume()` can turn a "no" into a result the model reads, as the quickstart does. `session.abort()` instead cancels the whole answer.

To find pending questions without a live snapshot, for example from an admin page, list them: `thread.listInterrupts({ status: "pending" })`. [Tools](tools.md) shows how to write a tool that asks, and [Plugins and hooks](../plugins/plugins-and-hooks.md) how a hook pauses.

## Recover after a crash

If the process stops while an answer is running (a crash, a killed container, a deploy without a graceful shutdown), the Thread still shows that answer as active. Restore the Session, find the answer and recover it:

```ts
const thread = await session.thread.get(session.thread.getId()!);
const { activeStreamId } = await thread!.snapshot();
if (activeStreamId && session.state.get().status !== "suspended") {
  await session.recover({ streamId: activeStreamId });
}
```

`recover()` continues from the last checkpoint. It never replays the whole answer: messages and tool results that were saved stay as they are. What happens next depends on where the answer stopped:

| Stopped | What `recover()` does |
| --- | --- |
| Between steps | Continues the answer. |
| Waiting for the model's reply | Marks that model call `interrupted`, unless its failure is already saved, and asks `model.recover` hooks. Calls the model again only if one returns `retry`; otherwise rejects with `RecoveryRequired`. |
| Running tools | Asks each unfinished tool's `recovery.reconcile()` what happened. Without a `recovery`, ends the answer as `cancelled` with reason `ToolOutcomeUnknown`. |
| Paused for input | Emits `stream.suspended` again; answer it with `resume()`. |

Hooks that ran after the last checkpoint run again. Which ones depends on what was saved last:

| Process lost before this was saved | Hooks that `recover()` runs again |
| --- | --- |
| The first model call of the answer | `stream.before`, `turn.start`, `model.select`, `context.prepare`, and `message.prepare` of a signal not yet delivered |
| The model's reply | `model.recover`; if it returns `retry`, a new call with `model.select`, `context.prepare`, `provider.request`, `model.response` and the reply's `message.prepare` |
| The start of the turn's first tool | `tool.prepare`, `tool.before` |
| The message of a tool whose result is saved | `tool.result` and that message's `message.prepare`; the tool does not run |
| The next model call after a turn | `turn.end`, `turn.decision`, then `turn.start`, `model.select`, `context.prepare` of the next turn, and `message.prepare` of a signal not yet delivered |
| The end of the answer | `turn.end`, `turn.decision`, and `message.prepare` of an output repair message |

A turn whose start was not saved starts again with a new `turnId`. The hooks start from the plugin state of the last checkpoint; [Session and Agent state](#state-for-one-answer-a-session-or-an-agent) is saved outside checkpoints and keeps what they already wrote.

A decision that a `stream.before`, `model.select`, `turn.decision`, `tool.before` or `model.recover` hook returned is saved at once and not asked for again for the same step. This also holds when you pass a new `context` to `recover()`: an approval given under the old context stays. Only `model.select` is asked again, when you pass a `model`. A hook that returned nothing has decided nothing, so it can run again. A finished tool never runs again, and a saved reply is never asked for again.

Put work that must happen once, such as sending a message, in an [effect](../reference/plugin.md#effects). Transformation and decision hooks have `context.effects`; `turn.start` and `turn.end` do not. In `message.prepare` for the input, nothing is saved yet and `effects.execute()` throws `UnsupportedBoundary`. Use `context.prepare` for work at the start of a turn and `turn.decision` for work at its end, with the `turnId` in the effect's key.

Notifications are not sent again for something that was already saved. If the process stops right after a save, the notifications that follow it are lost: `stream.started` and `input.received` after the input, `model.start` and `tool.start` after the checkpoint that comes before the call, `message.committed` and `model.end` after a reply, `message.committed` and `tool.end` after a tool's message, `model.error` after a failed model call, and `checkpoint.committed` after any checkpoint. For a complete count of tool calls, read the stored records with `controller.queries.listRecords("tool_executions", threadId)` and follow `nextCursor`.

`stream.end` is lost too when the process stops right after the `Terminal` checkpoint, and so is the `turn.end` of a turn that was cut off. The answer is stored as ended, so `recover()` rejects with `AlreadyTerminal` (an answer stored as `failed` can still be retried). If your code must act on every ended answer, do not rely on `stream.end` alone: after a restart, read the stored Streams with `controller.queries.listRecords("streams", threadId)` and handle those with an `endedAt` that you have not handled yet.

`recover()` also retries an answer that ended `failed`, from the last checkpoint before its `Terminal` one, as long as that `Terminal` checkpoint is still the Thread's current checkpoint; see [Retry a failed execution](executions.md#retry-a-failed-execution). The retry's checkpoints follow the `Terminal` one, which stays in `listCheckpoints()`, but carry the history and plugin state of the checkpoint the retry started from. It rejects with `InvalidTransition` once the Thread has moved on, and with `ResumeIncompatible` when the step it would continue from cannot be continued.

`recover()` also rejects with `StreamNotFound` for an unknown Stream, `AlreadyTerminal` for an answer that completed, stopped or was cancelled, or that failed because its answer did not match the `outputSchema` (send new input instead), `OwnerActive` while the crashed process's lease is still live (see [Ownership and leases](#ownership-and-leases)), and `ResumeIncompatible` when something the answer needs is no longer registered (see [What must match to continue](#what-must-match-to-continue)).

Executions you started with `agent.generate()` or `agent.stream()` on a Controller-bound Agent, without a Session, recover the same way through the Agent: `await agent.generate({ recover: { threadId, streamId } })` resolves with the outcome, and `agent.stream({ recover: { threadId, streamId } })` returns its events. To drop it instead, call `agent.abort(streamId)`; nothing is recovered first. An execution that a Session runs, or was the last to continue, is recovered and aborted through a Session. A standalone Agent keeps nothing to recover from and throws `RecoveryUnsupported`.

A graceful shutdown is different from a crash. `controller.dispose()` cancels running answers (they end with `status: "cancelled"`) and leaves paused ones pending, so there is nothing to recover afterwards.

### Model calls: RecoveryRequired and model.recover

When the crash happened while Beavory waited for the model, it cannot know whether the provider finished the request: you may already have been billed, and the model may have run server-side tools. So Beavory does not call the model again unless you say so. Without a policy, `recover()` rejects with `RecoveryRequired`, the Thread stays active, and you choose: add a policy and recover again, or `abort()` to drop the answer.

A `model.recover` hook is that policy. It runs whenever a model call fails, and after a crash: with the error code `InterruptedModelCall`, or with the real error when the call had failed and that was saved before the crash:

```ts
import { model, type Plugin } from "@beavory/core";

export const retryInterruptedCalls: Plugin = {
  id: "retry-interrupted-calls",
  setup(beavory) {
    beavory.hook(model.recover, event => {
      if (event.payload.error.code === "InterruptedModelCall") return { decision: "retry" };
    });
  },
};
```

The hook must be attached when the answer **starts**, not only when you recover it. The hooks an answer may consult are fixed at its start, so a plugin you add in the recovering process is not asked, and `recover()` still rejects with `RecoveryRequired`. Put the plugin in the Controller's `plugins` in every process. A retry counts against the answer's model-attempt limit, and a hook that returns `retry` for every error retries ordinary provider failures too, which is why the example checks the code.

### Tool calls: recovery and ToolOutcomeUnknown

When the crash happened while a tool was running, its action may or may not have happened: the payment may have gone through, the email may have been sent. Beavory never guesses. Without help, recovery ends the answer as `cancelled` with reason `ToolOutcomeUnknown`, and the model's history gets this tool result in place of the missing one:

```
Tool execution was interrupted. Its effects may already have been applied.
```

The tool does not run again. Input queued behind the answer is kept, so the next message can ask the model what to do, or a person can check the external system.

To let recovery find out what happened, give the tool a `recovery`. Beavory saves the tool's **idempotency key**, an ID for this one call, before the tool runs. After a crash, it passes the key to `reconcile()`, which checks the outside system:

```ts
import { defineTool } from "@beavory/core/tool";
import { z } from "zod";

interface Charge { id: string; amountCents: number }
declare const payments: {
  charge(request: { amountCents: number; idempotencyKey: string }): Promise<Charge>;
  findCharge(idempotencyKey: string): Promise<Charge | null>;
};

const chargeOrder = defineTool({
  name: "charge_order",
  description: "Charge the customer for an order.",
  inputSchema: z.object({ orderId: z.string(), amountCents: z.number().int() }),
  recovery: {
    idempotencyKey: (_input, { id }) => id,
    reconcile: async ({ key }) => {
      const charge = await payments.findCharge(key);
      if (!charge) return { status: "safeToRetry" };
      return { status: "completed", output: `Charged ${charge.amountCents} cents (${charge.id}).` };
    },
  },
  execute: async ({ amountCents }, context) => {
    // The same ID the key was built from, so the provider deduplicates retries.
    const charge = await payments.charge({ amountCents, idempotencyKey: context.toolExecutionId });
    return `Charged ${charge.amountCents} cents (${charge.id}).`;
  },
});
```

`reconcile()` returns one of three outcomes:

- `{ status: "completed", output }`: the action happened. The output is saved as the tool result, and the answer continues without running the tool.
- `{ status: "safeToRetry" }`: the action did not happen. The tool runs again in the original call's slot, so it does not count as an extra tool call.
- `{ status: "unknown" }`: you cannot tell either. The answer ends with `ToolOutcomeUnknown`, as without `recovery`.

Checkpoints do not make outside actions happen exactly once; your idempotency key and `reconcile()` do. For work that a plugin runs, such as a deploy started from a hook, use an **effect** instead: a registered action that Beavory runs at most once per key within a Thread and reconciles the same way. See [Reference: effects](../reference/plugin.md#effects).

## Ownership and leases

Only one process may write a Thread at a time. Before an answer starts, resumes or recovers, the process takes a **lease** on the Thread: a lock with an owner and an expiry time. While the answer runs, the process renews the lease every 10 seconds; each lease lasts 30 seconds. When the answer ends or pauses, the lease is released.

This has consequences you will see:

- **`OwnerActive`.** Another process holds a live lease on the Thread. After a crash, the dead process's lease lives up to 30 seconds, so a `recover()` right after a restart can reject with `OwnerActive`. Wait and try again. Two processes that start answers on the same Thread at the same moment get the same error, and only one answer runs.
- **`ThreadBusy`.** A new answer on a Thread that already has an active answer (running, paused or unfinished) fails with `ThreadBusy`, from any process. A Session's queue prevents this for its own input; it happens when two Sessions, or a Session and another caller, write one Thread.
- **A renewal that fails.** When a renewal fails because the lease expired or another process took the Thread, the answer stops at once with `OwnershipLost`. Any other failure, such as a storage timeout or a database failover, does not stop it: Beavory retries the renewal every 2 seconds, one at a time, and stops the answer with `OwnershipLost` only when no renewal succeeded by 5 seconds before its lease expires, counted from when the lease was taken or last renewed, so another process that takes the Thread over never runs beside it.
- **`OwnershipLost`.** A process that stalls longer than the lease, for example during a long garbage collection pause, can lose its lease to another process. Its next checkpoint is then refused, and its answer fails with `OwnershipLost` instead of overwriting the other process's work. Each new lease gets a higher **fencing token**, and backends check it on every commit, so a stale owner can never write again, even if it reuses its old owner name.

Paused answers hold no lease, so a person's answer can be handled by whichever process receives it. With several processes, keep one live Session handle per conversation, and route requests for that conversation to the process that holds it when you can; the lease protects your data when you cannot.

## What must match to continue

When an answer starts, Beavory records in its checkpoint which capabilities it runs with: the tools, the model provider and its connection, and every plugin hook except plain notifications, which only observe. A resume or recover checks that list against what the current Controller has registered. If a required tool, provider or hook is missing, or registered with another version or configuration, the call rejects with `ResumeIncompatible`.

This protects a paused answer from continuing under different rules than it started with. In practice:

- Deploy the same tools and plugins to every process that may resume or recover a conversation.
- Removing a plugin with a `tool.before` hook, for example, makes answers that started with it unresumable. Finish or abort them first, or keep the plugin.
- Changing a tool's `responseSchema` while a question is pending makes that question unanswerable (`ResumeIncompatible`). Change it after pending questions are answered.
- To move a paused answer to another model, pass `model` to `resume()` or `recover()`. The provider of that model must be registered.
- The structured output schema must be the same: pass the call's `outputSchema` again to `resume` or `recover`, or none when the answer started without one. A different or missing schema makes the call `ResumeIncompatible`.
- Output repair turns continue where they were. The repair message commits together with the used retry and the next turn's position, so a crash after it recovers into that turn without asking again, and the used `outputRetries` count is kept.

## Fork a conversation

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
- **What the fork gets.** The messages up to the fork point, the Thread's instructions and metadata, and Thread-owned [plugin state](#plugin-state), each according to its `fork` rule. The new Thread remembers its parent (`parentThreadId`, `sourceCheckpointId`) and starts with a `ForkCreated` checkpoint. Pass `metadata` to add to the copied metadata.
- **What it does not get.** Execution records, such as Streams and tool executions, stay with the original, and so do pending questions. The fork starts idle.
- **Unsafe fork points.** A fork point must not contain tool calls still waiting for results, because the fork would start with a question the model asked and nobody answered. Such points throw `UnsafeForkPoint`; `listCheckpoints()` marks safe ones with `forkable: true` and explains the others in `unsafeReason`, such as `UnresolvedToolCalls`.
- `fork()` does not select the new Thread. Call `switch()` to continue in it.

A forked Thread keeps a reference to its parent, so you cannot purge a Thread while a fork still points at it (`ThreadReferenced`).

## Plugin state

A plugin often needs memory of its own that belongs to the conversation: how many turns ran, a running summary, which documents were already shown. Keep it in the Thread's checkpoints with `beavory.state.define()`. It then rewinds and forks together with the messages. A Zod `schema` describes the value, and the value's type comes from it:

```ts
import { turn, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

class TurnCounterPlugin implements Plugin {
  readonly id = "turn-counter";

  setup(beavory: PluginContext): void {
    const counter = beavory.state.define({
      namespace: "turns",
      version: 1,
      schema: z.object({ turns: z.number().int() }),
      initial: { turns: 0 },
      fork: "reset", // a fork starts counting from zero
    });

    beavory.hook(turn.start, (_event, context) => {
      context.state.update(counter, previous => ({ turns: previous.turns + 1 }));
    });
  }
}
```

After one answer that called a tool and then replied, the Thread's current checkpoint holds `{ turns: 2 }`, and a fork of it holds `{ turns: 0 }`. Read the stored value from outside the plugin with `(await thread.snapshot()).state.pluginStates`.

- **Validation.** `initial` is checked when the state is defined, and every value you pass to `update()` is parsed with the schema; the parsed value (with defaults filled in) is what is stored, and it must be JSON. A value that does not match throws `InvalidData` with `details.target: "state"` and `details.namespace`, and the stored value stays as it was. Reads parse the stored value too, so `get()` never returns a value the type does not describe. A state schema must therefore accept its own output: `.trim()` and `.default()` are fine, a transform that changes the type is not and throws `InvalidConfiguration` when the state is defined.
- **When it is saved.** `update()` changes the value in memory; it is written with the next checkpoint. To write a checkpoint right away, call `await context.state.commit()`; it throws `UnsupportedBoundary` where an execution cannot commit.
- **Where you can use it.** `context.state` is available in `turn.start` and in execution hooks, such as transformations and decisions. Using a definition another plugin registered throws `RegistrationConflict`.
- **Forks.** `fork` is `"copy"` (the default), `"reset"` (back to `initial`), or a function that receives the value and the source and target Thread IDs and returns the fork's value, which is parsed like an update.
- **Changing the shape.** Raise `version` and add `migrate(value, fromVersion)` to upgrade stored values; what `migrate` returns is parsed with the schema. Without `migrate`, reading older data throws `PluginStateIncompatible`, and so does reading data from a newer version. If you change the schema without raising `version`, reading a value stored in the old shape throws `InvalidData`.

### State for one answer, a Session or an Agent

Not every value belongs to the whole conversation:

- **One answer or one turn.** `context.state.withOwner({ type: "stream", id: context.streamId })` (or `"turn"`) gives state that is dropped when the answer ends. Use it for scratch values, such as retries spent in this answer.
- **A Session or an Agent.** `context.state.owned({ type: "session", id })` (or `"agent"`) stores state outside checkpoints, for example a user's preference that should not rewind when they fork a conversation. It uses explicit compare-and-set:

```ts
import { turn, type Plugin } from "@beavory/core";
import { z } from "zod";

export const sessionTurnsPlugin: Plugin = {
  id: "session-turns",
  setup(beavory) {
    const sessionTurns = beavory.state.define({
      namespace: "session-turns",
      version: 1,
      schema: z.object({ turns: z.number().int(), lastTurnId: z.string().nullable() }),
      initial: { turns: 0, lastTurnId: null },
    });

    beavory.hook(turn.decision, async (event, context) => {
      const { turnId } = event.payload;
      if (!context.sessionId) return; // direct agent.generate() calls have no Session
      const usage = context.state.owned({ type: "session", id: context.sessionId });
      const current = await usage.read(sessionTurns); // { value, revision, version }
      if (current.value.lastTurnId === turnId) return; // counted before a crash
      await usage.update(sessionTurns, current.revision, { turns: current.value.turns + 1, lastTurnId: turnId });
      // → { value: { turns: 1, ... }, revision: 1 }, then { turns: 2, ... }, revision 2, ...
    });
  },
};
```

If another writer changed the value since your `read()`, `update()` throws `CommitConflict`; read again and retry. Owned state is not atomic with a Thread checkpoint, and neither forks nor `recover()` rewind it: a hook that runs again after a crash finds what it wrote the first time, which is why the example keeps the last `turnId`. The [Plugin reference](../reference/plugin.md#plugin-state) lists every method.

## Store independent records

Some data has nothing to do with a conversation's position: an audit log entry, a classifier's input and decision, a usage report. Store it as an **independent record**: an append-only JSON document in a namespace, tagged with a scope, in the same database. Records are not part of checkpoints, so they do not rewind, fork or disappear with a Thread.

Each namespace is described by a definition with a Zod schema. Register it with the Controller, or from a plugin with `beavory.storage.records.define()`, then pass the definition to every call:

```ts
import { z } from "zod";
import { Controller, defineRecord, stream, type Plugin, type Scope } from "@beavory/core";

export const answerAudit = defineRecord({
  namespace: "answer-audit",
  schema: z.object({
    threadId: z.string().nullable(),
    status: z.string(),
    reason: z.string().nullable().default(null),
  }),
});

export const answerAuditPlugin: Plugin = {
  id: "answer-audit",
  setup(beavory) {
    beavory.storage.records.define(answerAudit); // or new Controller({ ..., records: [answerAudit] })
    beavory.hook(stream.end, async event => {
      await beavory.storage.records.append(answerAudit, {
        scope: (event.scope ?? {}) as Scope, // the Thread's scope, such as { userId: "u1" }
        data: { threadId: event.threadId ?? null, status: event.payload.status, reason: event.payload.reason },
      });
    });
  },
};

// Later, for one user, from a plugin:
// await beavory.storage.records.list(answerAudit, { scope: { userId: "u1" } })
// → items like { id, namespace: "answer-audit", scope: { userId: "u1" }, data: { threadId: "t", status: "completed", reason: null }, createdAt }
```

A process that stops right after an answer's last checkpoint never sends its `stream.end`, so that answer has no audit record. If every answer needs one, put `event.streamId` in `data`, and after a restart compare the records with the stored Streams; see [Recover after a crash](#recover-after-a-crash).

- `define(definition)` registers a namespace. Several plugins may define the same definition; the namespace stays registered while any of them is attached. Another schema for a registered namespace throws `RegistrationConflict`, and so does using a definition that is not registered. `new Controller({ records: [...] })` registers definitions that every plugin and the [HTTP server](server/index.md) can use.
- `append(definition, { data, scope?, id? })` parses `data` with the schema and stores the parsed value (with defaults filled in), which must be JSON. It returns the record with `id` and `createdAt`, and `data` typed by the schema's output. Records are never updated; an `id` already used in the namespace throws `RegistrationConflict`.
- `get(definition, id, { scope })` returns one record, or `null` when it is missing or outside `scope`.
- `list(definition, { scope, limit, cursor })` pages through a namespace, oldest first, 50 per page by default. Omitting `scope` lists every scope, so pass the caller's scope.
- **Validation.** Data that does not match the schema throws `InvalidData` with `details.target: "record"` and `details.namespace`, and nothing is stored. Reads parse every stored row too, so a row written by an older schema or straight through the backend fails `get` and `list` with `InvalidData` naming `details.namespace` and `details.id`; the row itself is left as it was. A record schema must therefore accept its own output: `.trim()` and `.default()` are fine, a transform that changes the type is not and throws `InvalidConfiguration` on `append`.
- Before the Controller is ready, `append`, `get` and `list` throw `ControllerNotReady`. Define records in `setup` and use them from hooks that run after `initialize()`, such as `ready`, execution hooks or your own code.

Outside a Controller, for example in a batch job, wrap a backend's untyped record port: `createRecords(backend.records)` returns the same `define`, `append`, `get` and `list`. The backend port itself (`backend.records`) takes a namespace string and JSON data with no schema. [Storage](../integrations/storage.md#store-independent-records) shows a complete example. For job queues, claims or indexed queries, a plugin should own its own tables instead.

## What each backend guarantees

Every backend stores the same data and passes the same conformance suite: atomic checkpoint commits, compare-and-set on Sessions and owned plugin state, leases with fencing tokens, scope filtering, Thread paging in creation order, duplicate Thread IDs and batch records, forks and their lineage, the purge rules and `Disposed` after `close()`. They differ in durability and in how they coordinate processes:

| Backend | Survives a restart | Several processes | How writes are coordinated | Limits to know |
| --- | --- | --- | --- | --- |
| In memory | No | No | Inside the process | Everything is dropped on `dispose()`. |
| libSQL / SQLite | Yes | Yes, on one database file or libSQL server | Transactions; the lease is checked again inside the committing transaction | SQLite calls are synchronous, so large writes block the event loop. |
| PostgreSQL | Yes | Yes | Transactions with advisory locks; lease expiry uses the database clock | Every instance must use the same database and `schema`. |
| MongoDB | Yes | Yes | Snapshot transactions with majority acknowledgement; lease expiry uses the server clock | Needs a replica set or sharded cluster. Each message, record or plugin state must fit MongoDB's 16 MiB document limit. |

Deleting a Thread is a soft delete in every backend; `purge()` removes it for good, but only after a soft delete, while it has no active answer or live lease, and once no fork points at it. None of the backends removes tables that plugins own.

To use another database, implement `StorageBackend` and run `storageConformance` against it; see the [Storage reference](../reference/storage.md).

## Choosing where to keep data

| Data | Keep it in | Rewinds and forks with the conversation | Notes |
| --- | --- | --- | --- |
| Messages and tool results | The Thread, automatically | Yes | Read with `getHistory()` |
| Plugin data about one conversation: counters, summaries, flags | Thread plugin state, `beavory.state.define()` | Yes, per the `fork` rule | Saved with checkpoints |
| Scratch data for one answer or turn | `context.state.withOwner({ type: "stream", id })` | Dropped when the answer ends | |
| Settings for a user's Session or for the Agent | `context.state.owned({ type: "session", id })` | No | Compare-and-set; not atomic with checkpoints |
| Logs, audits, classifier results | Independent records, `defineRecord` and `storage.records` | No | Append-only, typed by a schema, listed by namespace and scope |
| Queues, claims, data you query by many fields | Your plugin's own tables | No | You own the schema and migrations |

## Related

| Goal | Start here |
| --- | --- |
| Store state in libSQL, PostgreSQL or MongoDB | [Storage](../integrations/storage.md) |
| Write a tool that asks for approval | [Tools](tools.md) |
| Pause from a hook, or retry a model call on recovery | [Plugins and hooks](../plugins/plugins-and-hooks.md) and [Reference: Decisions](../reference/decisions.md) |
| Run an outside action at most once from a plugin | [Reference: effects](../reference/plugin.md#effects) |
| Hold a conversation and switch threads | [Sessions and threads](sessions-and-threads.md) |
| Write your own storage backend | [Reference: Storage](../reference/storage.md) |

For every method, see the [Thread](../reference/thread.md), [Session](../reference/session.md) and [Storage](../reference/storage.md) references.
