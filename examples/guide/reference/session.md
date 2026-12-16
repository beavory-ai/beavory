---
title: Session
description: A Session holds one conversation's selected Thread and model, queues follow-up input and delivers execution events to subscribers.
---

# Session

A `Session` is one conversation handle on a [Controller](controller.md). It selects a [Thread](thread.md) and a model, queues input with `followUp()`, runs one foreground execution at a time and delivers events to subscribers. Create one with `controller.createSession()` or restore one with `controller.getSession()`; there is no public constructor.

## Usage example

```ts
import { stream, text } from "@tessar/core";

await controller.initialize();
const session = await controller.createSession({ scope: { userId: "u-1" } });
await session.thread.create({ title: "Billing question" });

const unsubscribe = session.subscribe(event => {
  if (event.type === text.delta) process.stdout.write(event.payload.delta);
  if (event.type === stream.suspended) console.log(event.payload.interrupt.payload);
});

const receipt = await session.followUp("My name is Alex.");
console.log(receipt.threadId);
await session.followUp("What is my name?");
```

## Properties

| Name | Type | Description |
| --- | --- | --- |
| `id` | `string` | Session ID. |
| `agent` | `Agent` | The Controller's Agent. |
| `controller` | `Controller` | The owning Controller. |
| `state` | `{ get(): RuntimeState }` | Latest render snapshot. Never reads storage. |
| `model` | object | Model selection methods. See [model](#model). |
| `thread` | object | Thread selection and management. See [thread](#thread). |
| `followUp` | function | Queues input. See [followUp()](#followup). |

`RuntimeState` has `status`, `messages`, `currentMessage`, `tools`, `interrupt`, `queuedInputs` and `error`. See [streaming](../docs/streaming.md#render-from-snapshots).

## Methods

### followUp()

```ts
followUp(input: string | MessageData | readonly MessageData[]): Promise<QueuedInputReceipt>
followUp.count(): number
followUp.isEmpty(): boolean
```

Queues input on the selected Thread and resolves with `{ id, threadId }` once queued, not when the model answers. Queued input starts after the current execution; the model selected at queue time is used. Emits `session.input.queued`. While an execution is suspended, queued input waits. If an execution fails, stops or is cancelled, queued input is discarded with `session.input.discarded`.

Throws `ThreadNotSelected` without a selected Thread, `SessionBusy` while a control operation is pending, and `InputQueueFull` beyond 100 queued admissions or 4 MiB.

### subscribe()

```ts
subscribe(observer: (event: StreamEvent) => unknown): () => void
subscribe(name: EventName, observer: (event) => unknown): () => void
```

Receives every Session, Thread and stream event, or only events named `name` with a narrowed payload. Returns an unsubscribe function. Observer errors are reported as diagnostics and do not stop delivery.

```ts
import { stream } from "@tessar/core";

const off = session.subscribe(stream.end, event => {
  console.log(event.payload.status);
});
```

### resume()

```ts
resume(options: { interruptId: string; value: JsonValue; model?: Model | ModelRef }): Promise<ExecutionReceipt>
```

Answers a pending interrupt on the selected Thread and continues the execution. Resolves with `{ streamId, threadId }` once admitted; events arrive through `subscribe()`. Uses the execution's original model unless `model` is given. Rejects with an error if the answer is invalid; the request stays pending.

### recover()

```ts
recover(options: { streamId: string; model?: Model | ModelRef }): Promise<ExecutionReceipt>
```

Continues an execution that was interrupted, for example by a process crash, from its last checkpoint.

### abort()

```ts
abort(reason?: string): Promise<void>
```

Cancels the running or suspended execution on the selected Thread, frees the Thread and discards queued input. `reason` defaults to `"Cancelled"`. Does nothing if the Thread has no active execution.

### isIdle()

```ts
isIdle(): boolean
```

`true` when nothing is running, queued or being admitted. A suspended execution counts as idle.

### metadata()

```ts
metadata(): JsonObject
```

Metadata given to `createSession()`.

### scope()

```ts
scope(): Scope
```

The Session scope. Every Thread operation is filtered by it. Scope filters stored state; it is not authorization.

### dispose()

```ts
dispose(): Promise<void>
```

Closes the Session: discards queued input, emits `session.closed` and removes observers. Throws `SessionBusy` while work is running or a control operation is pending; call `abort()` first. Every other method then throws `Disposed`.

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
| `model.info()` | `{ id, name, profile, options? }` | Selected model, its profile and stored options. |
| `model.list()` | `readonly { id, name, profile }[]` | Models known to the Controller's providers, plus the selected one. |
| `model.switch(modelId, options?)` | `Promise<void>` | Selects another model for future input. A bare ID keeps the provider and connection; `providerId/modelId` changes provider. `options` are applied over the destination's defaults. |
| `model.setEffort(level)` | `Promise<void>` | Maps an effort level to provider options. Throws `UnsupportedOption` if the provider has no effort mapping. |

Changes emit `session.model.changed` and can be vetoed by `session.model.before-change` hooks.

## thread

Methods that take a `ThreadTarget` (`{ threadId?: string }`) act on the selected Thread when `threadId` is omitted.

| Method | Returns | Description |
| --- | --- | --- |
| `thread.create(options?)` | `Promise<Thread>` | Creates and selects a Thread. Options: `id`, `title`, `messages` (`readonly MessageData[]`), `metadata`. |
| `thread.switch(id)` | `Promise<Thread>` | Selects an existing Thread in scope. |
| `thread.get(id)` | `Promise<Thread \| null>` | A Thread handle in scope, without selecting it. |
| `thread.getId()` | `string \| null` | The selected Thread ID. |
| `thread.list(options?)` | `Promise<Page<ThreadInfo>>` | Threads in scope. Accepts `limit` and `cursor`. |
| `thread.rename(title, target?)` | `Promise<void>` | Sets the Thread title. |
| `thread.fork(options?)` | `Promise<Thread>` | Copies a Thread. Options: `id`, `atCheckpointId` or `atMessageId`, `metadata`, `threadId`. Does not select the fork. |
| `thread.delete(target?)` | `Promise<void>` | Soft-deletes a Thread. |
| `thread.purge(target?)` | `Promise<void>` | Permanently deletes a Thread. |
| `thread.getHistory(options?)` | `Promise<HistoryPage>` | Messages of a Thread. Options: `limit`, `cursor`, `atCheckpointId`, `threadId`. |

`create()` and `switch()` throw `SessionBusy` while work is running or input is queued. Control operations (Thread create, switch, rename, fork, delete, purge, model switch, `resume()` and `recover()`) run one at a time; await each before calling `followUp()`. A fork point must not contain unresolved tool calls (`UnsafeForkPoint`).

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
