---
title: Session
description: A Session holds one conversation's selected Thread and model, queues follow-up input and delivers execution events to subscribers.
---

# Session

A `Session` is one conversation handle. It selects a [Thread](thread.md) and a model, queues input with `followUp()`, runs one foreground execution at a time and delivers events to subscribers. Get one from a [Controller](controller.md) with `createSession()` or `getSession()`; there is no public constructor.

## Usage example

```ts
import { stream, text } from "@tessar/core";

await controller.initialize();
const session = await controller.createSession({ scope: { userId: "u-1" } });
await session.thread.create({ title: "Billing question" });

const unsubscribe = session.subscribe(event => {
  if (event.type === text.delta) process.stdout.write(event.payload.delta);
  if (event.type === stream.suspended) console.log(event.payload.interrupt?.payload);
});

const receipt = await session.followUp("My name is Alex.");
console.log(receipt.threadId);
await session.followUp("What is my name?");
```

## At a glance

| Task | Member |
| --- | --- |
| Send input | [`followUp()`](#followup), `followUp.count()`, `followUp.isEmpty()` |
| Receive events | [`subscribe()`](#subscribe) |
| Render the current state | [`state.get()`](#stateget) |
| Answer or continue paused work | [`resume()`](#resume), [`recover()`](#recover) |
| Stop work | [`abort()`](#abort), [`isIdle()`](#isidle) |
| Choose a model | [`model.*`](#model) |
| Create, select and manage Threads | [`thread.*`](#thread) |
| Read Session data | `id`, [`metadata()`](#metadata), [`scope()`](#scope) |
| Close | [`dispose()`](#dispose), [`isDisposed()`](#isdisposed) |

## Properties

| Name | Type | Description |
| --- | --- | --- |
| `id` | `string` | Session ID. |
| `agent` | `Agent` | The Controller's Agent. |
| `controller` | `Controller` | The owning Controller. |
| `state` | `{ get(): RuntimeState }` | Latest render snapshot. See [state.get()](#stateget). |
| `followUp` | function | Queues input. See [followUp()](#followup). |
| `model` | object | Model selection. See [model](#model). |
| `thread` | object | Thread selection and management. See [thread](#thread). |

## Errors common to every method

| Code | When |
| --- | --- |
| `ControllerNotReady`, `Disposed` | The Controller is not ready, or the Session or Controller is closing or disposed. |
| `SessionBusy` | A control operation is pending, or the operation needs an idle Session. |
| `ThreadNotSelected` | The method acts on the selected Thread and none is selected. |
| `ThreadNotFound` | The target Thread does not exist or does not match the Session scope. |
| `CommitConflict` | Another handle changed this Session in storage. Restore a current handle with `controller.getSession()`. |
| `ThreadBusy` | Another Session, or another execution, is already writing the selected Thread. |

Control operations run one at a time: Thread create, switch, rename, fork, delete and purge, model switch and setEffort, `resume()` and `recover()`. Await each one; a second one, or `followUp()`, sent while one is pending throws `SessionBusy`.

## Methods

### followUp()

```ts
followUp(input: string | MessageData | readonly MessageData[]): Promise<QueuedInputReceipt>
followUp.count(): number
followUp.isEmpty(): boolean
```

Queues input on the selected Thread and resolves with `{ id, threadId }` once queued, not when the model answers. Queued input starts after the current execution and uses the model selected when it was queued. Emits `session.input.queued`.

- While an execution is suspended, queued input waits for `resume()`. After `controller.getSession()`, input on a Thread with unfinished work waits until `resume()`, `recover()` or `abort()` ends it.
- The queue lives in memory. Input that has not started is lost if the process stops.
- If an execution fails, stops or is cancelled, queued input is discarded with `session.input.discarded`.
- `count()` and `isEmpty()` read the queue length.

Throws `ThreadNotSelected` without a selected Thread, `SessionBusy` while a control operation is pending, and `InputQueueFull` beyond 100 queued admissions or 4 MiB.

### subscribe()

```ts
subscribe(observer: (event: StreamEvent) => unknown): () => void
subscribe<N extends AnyEvent>(name: N, observer: (event: EventEnvelope<PayloadOf<N>, N>) => unknown): () => void
```

Receives every Session, Thread and stream event, or only events named `name` with a narrowed payload. Returns an unsubscribe function. Observer errors are reported as diagnostics and do not stop delivery. Subscribers observe; they are not awaited like plugin hooks.

```ts
import { stream } from "@tessar/core";

const off = session.subscribe(stream.end, event => {
  console.log(event.payload.status);
});
```

### state.get()

```ts
state.get(): RuntimeState
```

The latest render snapshot. It never reads storage: it is restored once when the Session is created, restored or switches Thread, then updated from events. Every update is also sent as a `state.changed` event (the `stateChanged` constant). See [render from snapshots](../docs/streaming.md#render-from-snapshots).

| `RuntimeState` field | Type | Description |
| --- | --- | --- |
| `status` | `StreamStatus \| "idle" \| "closed"` | Status of the current execution. After a storage or ownership failure (`StorageUnavailable`, `CommitConflict`, `OwnershipLost`) it shows what storage holds; work that storage still records as running reads `"interrupted"`, so recover or abort it. |
| `threadId` | `string \| null` | Thread of the current execution, or the selected Thread after a restore. |
| `streamId` | `string \| null` | The current or last execution; after a restore, the Thread's active execution or `null`. |
| `messages` | `readonly RuntimeMessage[]` | Committed messages and the current draft, in conversation order. |
| `currentMessage` | `RuntimeDraft \| null` | The assistant message being streamed. |
| `tools` | `readonly StateTool[]` | Tool calls of the current execution: `id`, `toolCallId`, `toolName`, `status` (`ToolExecutionStatus`), `progress`, `result`, `error`. |
| `interrupt` | `InterruptRecord \| null` | The pending interrupt while suspended. |
| `usage` | `UsageSummary` | Token usage of the current execution, summed after each model call; the outcome's exact `usage` when it ends or suspends. |
| `reason` | `string \| null` | The outcome's `reason`, set when the execution ends or suspends. |
| `queuedInputs` | `number` | Inputs waiting in the queue. |
| `error` | `ErrorInfo \| null` | The last execution error. |

A `RuntimePart` is a streamed `text`, `reasoning` or `tool-call` part with `partId`, `partIndex` and `status` (`streaming`, `completed` or `interrupted`). `RuntimeDraft` is a message whose content is only `RuntimePart`s; `RuntimeMessage` mixes stored [content parts](messages.md) and `RuntimePart`s.

### resume()

```ts
resume(options: { interruptId: string; value: JsonValue; model?: Model | ModelRef }): Promise<ExecutionReceipt>
```

Answers a pending interrupt on the selected Thread and continues the execution. Resolves with `{ streamId, threadId }` once admitted; events arrive through `subscribe()`. Uses the execution's original model unless `model` is given. If the answer is invalid it rejects and the request stays pending.

### recover()

```ts
recover(options: { streamId: string; model?: Model | ModelRef }): Promise<ExecutionReceipt>
```

Continues an execution that was interrupted, for example by a process crash, from its last checkpoint. A restored Session never does this by itself. Find the Stream ID with `thread.snapshot()`, whose `activeStreamId` is set while the Thread has unfinished work. What happens depends on where the execution stopped:

| Stopped | Result |
| --- | --- |
| Between steps | The execution continues. |
| Waiting for a model response | The attempt is marked `interrupted` (`InterruptedModelCall`) and `model.recover` runs. Only a `retry` decision calls the model again; otherwise `recover()` rejects with `RecoveryRequired`. The handler must have been registered when the execution started. |
| Running tools | Each unfinished tool with `recovery` runs `reconcile()`: `completed` saves the result, `safeToRetry` runs the tool again in the original call's budget slot. A tool without `recovery`, or an `unknown` result, ends the execution as `cancelled` with reason `ToolOutcomeUnknown`; queued input is kept. |
| Suspended | `stream.suspended` is emitted again with the pending interrupt. Answer it with `resume()`. |

The crashed process's lease on the Thread lasts up to 30 seconds. Until it expires, `recover()` rejects with `OwnerActive`. It rejects with `StreamNotFound` for an unknown Stream, `AlreadyTerminal` for one that already ended, and `ResumeIncompatible` when a plugin, tool or provider the execution needs is no longer registered.

### abort()

```ts
abort(reason?: string): Promise<void>
```

Cancels the running or suspended execution on the selected Thread, frees the Thread and discards queued input. `reason` defaults to `"Cancelled"`. Does nothing if the Thread has no active execution.

### isIdle()

```ts
isIdle(): boolean
```

`true` when nothing is running, queued or being admitted and no control operation is pending. A suspended execution counts as idle.

### metadata()

```ts
metadata(): JsonObject
```

The `metadata` given to `createSession()`.

### scope()

```ts
scope(): Scope
```

The Session scope. Every Thread operation is filtered by it. Scope filters stored state; it is not authorization.

### dispose()

```ts
dispose(): Promise<void>
```

Closes the Session: discards queued input, emits `session.closed` and removes observers. Throws `SessionBusy` while work is running or a control operation is pending; call `abort()` first. A suspended execution does not block it. Every other method then throws `Disposed`. `controller.dispose()` closes every live Session.

### isDisposed()

```ts
isDisposed(): boolean
```

`true` after `dispose()` or `controller.dispose()`.

## model

| Method | Returns | Description |
| --- | --- | --- |
| `model.get()` | `string` | Selected model as `providerId/modelId`. |
| `model.name()` | `string` | Selected model ID without the provider. |
| `model.info()` | `SessionModelInfo & { options? }` | Selected model `{ id, name, profile }` and its stored options. |
| `model.list()` | `readonly SessionModelInfo[]` | Models known to the Controller's providers, plus the selected one. |
| `model.switch(modelId, options?)` | `Promise<void>` | Selects another model for future input. A bare ID keeps the provider and connection; `providerId/modelId` changes provider. `options` are applied over the destination's defaults and replace earlier overrides. |
| `model.setEffort(level)` | `Promise<void>` | Maps an effort level to provider options. Throws `UnsupportedOption` if the provider has no effort mapping. |

`switch()` throws `UnsupportedOption` for connection or request fields in `options`, such as `apiKey` or `messages`. A switch that changes nothing does nothing. Changes emit `session.model.changed`. A `session.model.before-change` hook can veto them with `OperationDenied`.

## thread

Methods that take a `ThreadTarget` (`{ threadId?: string }`) act on the selected Thread when `threadId` is omitted. Returned `Thread` handles read history and records; see [Thread](thread.md).

| Method | Returns | Description |
| --- | --- | --- |
| `thread.create(options?)` | `Promise<Thread>` | Creates and selects a Thread. `SessionThreadOptions`: `id`, `title`, `messages` (`readonly MessageData[]`), `metadata`. Other keys throw `InvalidConfiguration`. |
| `thread.switch(id)` | `Promise<Thread>` | Selects an existing Thread in scope. A `session.thread.before-switch` hook can veto it. |
| `thread.get(id)` | `Promise<Thread \| null>` | A Thread handle in scope, without selecting it. |
| `thread.getId()` | `string \| null` | The selected Thread ID. |
| `thread.list(options?)` | `Promise<Page<ThreadInfo>>` | Threads in scope. Accepts `limit` and `cursor`. |
| `thread.rename(title, target?)` | `Promise<void>` | Sets the Thread title. |
| `thread.fork(options?)` | `Promise<Thread>` | Copies a Thread. `ForkOptions`: `id`, `atCheckpointId` or `atMessageId`, `metadata`, `threadId`. Does not select the fork. |
| `thread.delete(target?)` | `Promise<void>` | Soft-deletes a Thread. Deleting the selected Thread clears the selection. |
| `thread.purge(target?)` | `Promise<void>` | Permanently deletes a Thread. |
| `thread.getHistory(options?)` | `Promise<HistoryPage>` | Messages of a Thread. Options: `limit`, `cursor`, `atCheckpointId`, `threadId`. |

`create()` and `switch()` throw `SessionBusy` while work is running or input is queued. A fork point must not contain unresolved tool calls (`UnsafeForkPoint`). Thread fork, rename and delete gates can veto with `OperationDenied`; see [decisions](decisions.md).

```ts
const fork = await session.thread.fork({ id: "conversation-42-copy" });
const page = await session.thread.getHistory({ limit: 20 });
```

## Related

- [Sessions and threads guide](../docs/sessions-and-threads.md)
- [Streaming guide](../docs/streaming.md)
- [Controller](controller.md)
- [Thread](thread.md)
- [Events and hooks](events-and-hooks.md)
