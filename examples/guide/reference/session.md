---
title: Session
description: A Session holds one conversation's selected Thread and model, queues follow-up input and delivers execution events to subscribers.
---

# Session

A `Session` is one conversation handle. It selects a [Thread](thread.md) and a model, queues input with `followUp()`, runs one foreground execution at a time and delivers events to subscribers. Get one from a [Controller](controller.md) with `createSession()` or `getSession()`; there is no public constructor. A Session carries its Agent's types ([Types from your Agent](agent.md#types-from-your-agent)): call options take `ContextInput<typeof agent>`, `state.get()` returns `AgentState<typeof agent>` and subscribers receive `AgentEvent<typeof agent>`.

## Usage example

```ts
import { stream, text } from "@beavory/core";

await controller.initialize();
const session = await controller.createSession({ scope: { userId: "u-1" } });
await session.thread.create({ title: "Billing question" });

const unsubscribe = session.subscribe(event => {
  if (event.type === text.delta) process.stdout.write(event.payload.delta);
  if (event.type === stream.suspended) console.log(event.payload.interrupt?.payload);
});

const receipt = await session.followUp("My name is Alex.");
console.log(receipt.streamId, receipt.threadId);
await session.followUp("What is my name?");
```

## At a glance

| Task | Member |
| --- | --- |
| Send input | [`followUp()`](#followup), [`sendSignal()`](#sendsignal), `followUp.count()`, `followUp.isEmpty()` |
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
| `state` | `{ get(): AgentState<typeof agent> }` | Latest render snapshot. See [state.get()](#stateget). |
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
followUp<M extends ModelSelection>(input: string | MessageData | readonly MessageData[], options?: SessionCallOptions<typeof agent, M>): Promise<ExecutionReceipt>
followUp.count(): number
followUp.isEmpty(): boolean

type SessionCallOptions<A, M> = Omit<AgentCallOptions<M, ContextInput<A>>, "id" | "scope">;
// { model?, modelOptions?, context?, limits?, disabledTools?, signal?, outputSchema? }
```

Queues input on the selected Thread and resolves with `{ streamId, threadId }` once queued, not when the model answers. The stream id is reserved at queue time: the execution the input starts has that id, so `thread.getStream(receipt.streamId)` reads its record once it has started, and the last `state.get()` after it ends carries the same `status`, `reason`, `usage`, `interrupt` and `error` as `agent.generate()` returns. Queued input starts after the current execution and uses the model selected when it was queued. Emits `session.input.queued`.

- `model` applies to this input only and does not change the selected model. A string is read like `model.switch()` reads it (`"model"` or `"provider/model"`); a model object is used as is. It types `modelOptions` like an Agent call ([`ModelOptionsFor`](model-provider.md#modeloptionsmap)).
- `modelOptions` are merged over the options of the model this input runs with. When the Agent's `contextSchema` has a required key, `context` and so `options` are required (a type error otherwise). `context` is checked by the Agent's `contextSchema` when `followUp()` is called, so an invalid value rejects with `InvalidData` and nothing is queued; hooks read it. `limits` replace the Agent's limits for this execution.
- `disabledTools` names tools this input's execution does not offer to the model and refuses. A name the Agent does not have rejects with `UnknownTool` and nothing is queued.
- `outputSchema` asks this input for structured output, as with the Agent's [`outputSchema` call option](agent.md#agentcalloptions); without it the execution has `output: null`.
- `signal`: aborted while the input waits, the input is removed and `session.input.discarded` fires with cause `"cancelled"`; aborted once it runs, the execution is cancelled with the signal's reason and the inputs queued behind it still run (unlike `abort()`, which discards the queue). Once the execution stores a question for a person, the signal does nothing; `abort()` cancels it. An input whose signal aborts while it is being admitted is discarded the same way, without starting. A signal that is already aborted throws `Cancelled`.

- While an execution is suspended, queued input waits for `resume()`. After `controller.getSession()`, input on a Thread with unfinished work waits until `resume()`, `recover()` or `abort()` ends it.
- The queue lives in memory. Input that has not started is lost if the process stops.
- If an execution fails or stops, or `abort()` cancels it, queued input is discarded with `session.input.discarded` and the matching cause. An execution cancelled through its own `signal` keeps the queue, as described above.
- `followUp.count()` and `followUp.isEmpty()` read the queue length.

Throws `ThreadNotSelected` without a selected Thread, `SessionBusy` while a control operation is pending, `InvalidConfiguration` for invalid `limits` or `modelOptions` or an `outputSchema` that is not a Zod schema, and `InputQueueFull` beyond 100 queued admissions or 4 MiB.

### sendSignal()

```ts
sendSignal(options: Omit<SendSignalOptions, "threadId" | "streamId" | "scope">): Promise<void>
```

Sends a signal to the selected Thread, like `agent.sendSignal({ threadId })` with this Session's scope: the running execution sees it before its next model request, and an idle Thread starts a new execution with it. Throws `ThreadNotSelected` without a selected Thread. See [Signals](../docs/sessions/signals.md).

### subscribe()

```ts
subscribe(observer: (event: AgentEvent<typeof agent>) => unknown): () => void
subscribe<N extends AnyEvent>(name: N, observer: (event: AgentEvent<typeof agent, N>) => unknown): () => void
```

Receives every Session, Thread and stream event, or only events named `name` with a narrowed payload. Returns an unsubscribe function. Observer errors are reported as diagnostics and do not stop delivery. Subscribers observe; they are not awaited like plugin hooks.

```ts
import { stream } from "@beavory/core";

const off = session.subscribe(stream.end, event => {
  console.log(event.payload.status);
});
```

### state.get()

```ts
state.get(): AgentState<typeof agent>
```

The latest render snapshot. It never reads storage: it is restored once when the Session is created, restored or switches Thread, then updated from events. Every update is also sent as a `state.changed` event (the `stateChanged` constant). See [render from snapshots](../docs/agents/streaming.md#render-from-snapshots).

| `RuntimeState` field | Type | Description |
| --- | --- | --- |
| `status` | `StreamStatus \| "idle" \| "closed"` | Status of the current execution. After a storage or ownership failure (`StorageUnavailable`, `CommitConflict`, `OwnershipLost`) it shows what storage holds; work that storage still records as running reads `"interrupted"`, so recover or abort it. |
| `threadId` | `string \| null` | Thread of the current execution, or the selected Thread after a restore. |
| `streamId` | `string \| null` | The current or last execution; after a restore, the Thread's active execution or `null`. |
| `messages` | `readonly RuntimeMessage[]` | Committed messages and the current draft, in conversation order. |
| `currentMessage` | `RuntimeDraft \| null` | The assistant message being streamed. |
| `tools` | `readonly StateTool[]` | Tool runs of the current execution, in the order the model called them: `id` (`toolExecutionId` in tool events), `toolCallId`, `toolName`, `arguments`, `status` (`ToolExecutionStatus`), `progress`, `result`, `output` (the validated value the tool returned, `null` until then and for a `ToolMessage` result), `error`. Narrowed by `toolName`, with `progress` and `output` typed from the tool's schemas. |
| `interrupt` | `InterruptOf<typeof agent> \| null` | The pending interrupt while suspended. |
| `output` | `JsonValue \| null` | With an `outputSchema`: the answer's JSON parsed so far while it streams (not validated, `null` again at each model request), then the outcome's validated `output` when the execution completes; `null` for every other status and without an `outputSchema`. |
| `usage` | `UsageSummary` | Token usage of the current execution, summed after each model call; the outcome's exact `usage` when it ends or suspends. |
| `reason` | `string \| null` | The outcome's `reason`, set when the execution ends or suspends. |
| `queuedInputs` | `number` | Inputs waiting in the queue. |
| `error` | `ErrorInfo \| null` | The last execution error. |

A `RuntimePart` is a streamed `text`, `reasoning` or `tool-call` part with `partId`, `partIndex` and `status` (`streaming`, `completed` or `interrupted`). A streamed `tool-call` part has `toolCallId` and `toolName` like a stored one, and `arguments` once completed. `RuntimeDraft` is a message whose content is only `RuntimePart`s; `RuntimeMessage` mixes stored [content parts](messages.md) and `RuntimePart`s.

### followUp.count()

```ts
followUp.count(): number
```

The number of inputs waiting in the follow-up queue.

### followUp.isEmpty()

```ts
followUp.isEmpty(): boolean
```

`true` when no input is waiting in the follow-up queue.

### resume()

```ts
resume<M extends ModelSelection>(options: SessionContinuationOptions<typeof agent, M> & SessionResumeTarget<typeof agent>): Promise<ExecutionReceipt>

type SessionContinuationOptions<A, M> = Omit<ContinuationCallOptions<M, ContextInput<A>>, "scope">;
```

Answers a pending interrupt on the selected Thread and continues the execution. `interrupt` is the pending interrupt record, such as `state.get().interrupt`; only its `id` is read. As with the Agent's [`ResumeTarget`](agent.md#generate), `value` must be the input of that interrupt's `responseSchema`: narrow by `interrupt.definitionId` when the Agent has several. A Session of an untyped Agent also takes `{ id }` and any JSON `value`. Resolves with `{ streamId, threadId }` once admitted; events arrive through `subscribe()`. Uses the execution's original model unless `model` is given; `modelOptions` are merged over the stored options and `limits` and `disabledTools` replace the stored ones for the rest of the execution, as with an Agent continuation. `context` is checked when `resume()` or `recover()` is called (an invalid value rejects with `InvalidData` and changes nothing) and replaces the stored context; without it the stored one stays. An execution started with an `outputSchema` needs the same schema passed again, and one started without needs none; otherwise it rejects with `ResumeIncompatible` and the interrupt stays pending. `signal` cancels the continued execution while it runs. Once the execution suspends again, the call has ended and its `signal` no longer applies (the same holds for `followUp()` and `recover()`): cancel a waiting execution with `abort()`. An Agent's Controller handle differs here and keeps honouring its signal while suspended. If the answer is invalid it rejects and the request stays pending. Options without an `interrupt` object reject with `InvalidConfiguration` before anything runs.

### recover()

```ts
recover<M extends ModelSelection>(options: SessionContinuationOptions<typeof agent, M> & { streamId: string }): Promise<ExecutionReceipt>
```

Call options apply as for `resume()`. `M` is inferred from the call's `model`, which types `modelOptions` ([ModelSelection](model-provider.md#modelselection)); you never write it.

Continues an execution that was interrupted, for example by a process crash, from its last checkpoint, or retries one that failed. A restored Session never does this by itself. Find the Stream ID with `thread.snapshot()`, whose `activeStreamId` is set while the Thread has unfinished work. What happens depends on where the execution stopped:

| Stopped | Result |
| --- | --- |
| Between steps | The execution continues. |
| Waiting for a model response | The attempt is marked `interrupted` (`InterruptedModelCall`), unless its failure is already stored, which it keeps, and `model.recover` runs with that error. Only a `retry` decision calls the model again; otherwise `recover()` rejects with `RecoveryRequired`. The handler must have been registered when the execution started. |
| Running tools | Each unfinished tool with `recovery` runs `reconcile()`: `completed` saves the result, `safeToRetry` runs the tool again in the original call's budget slot. A tool without `recovery`, or an `unknown` result, ends the execution as `cancelled` with reason `ToolOutcomeUnknown`; queued input is kept. |
| Suspended | `stream.suspended` is emitted again with the pending interrupt. Answer it with `resume()`. |
| Failed | The execution is retried from its last saved step with the same `streamId`: a failed model request is sent again without asking `model.recover` (only `model.select` and `context.prepare` hooks can still block it), finished tools don't run again, and the input is not added twice. The failed request counts toward the stored limits and the outcome's `usage`. Only while the failure is the Thread's latest work; otherwise rejects with `InvalidTransition`. See [Retry a failed execution](../docs/agents/errors-and-retries.md#retry-a-failed-execution). |

The crashed process's lease on the Thread lasts up to 30 seconds. Until it expires, `recover()` rejects with `OwnerActive`. It rejects with `StreamNotFound` for an unknown Stream, `AlreadyTerminal` for one that completed, stopped or was cancelled, and `ResumeIncompatible` when a plugin, tool or provider the execution needs is no longer registered, the `outputSchema` passed differs from the one the execution started with, or a failed execution's last saved step cannot be continued. With the default in-memory backend, a failed execution can be retried only while the process runs.

### abort()

```ts
abort(options?: { reason?: string }): Promise<void>
```

Cancels the running or suspended execution on the selected Thread and frees the Thread. `reason` defaults to `"Cancelled"`, and an empty `reason` records it too, as for `agent.abort()`; one that cannot be stored, because it holds U+0000 or a lone surrogate, rejects with `InvalidData` before anything stops. Input queued before the execution ends is discarded; input sent after `await abort()` runs. Resolves once the cancellation is stored, and rejects with the error when it could not be stored, like `agent.abort()`; an abort that arrives while one of the execution's awaited hooks is running, or that such a hook awaits, resolves once the cancel is accepted, not committed, because the execution cannot end until that hook returns. Handlers of per-delta events count: with a plugin that does I/O on `text.delta` or `reasoning.delta`, such as a logging or tracing plugin, an abort during model streaming often resolves before the commit. Does nothing if the Thread has no active execution.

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

The model of future input. Changes emit `session.model.changed`. A `session.model.before-change` hook can veto them with `OperationDenied`.

### model.get()

```ts
model.get(): string
```

Selected model as `providerId/modelId`.

### model.name()

```ts
model.name(): string
```

Selected model ID without the provider.

### model.info()

```ts
model.info(): SessionModelInfo & { options?: JsonObject }
```

Selected model `{ id, name, profile }` and its stored options.

### model.list()

```ts
model.list(): readonly SessionModelInfo[]
```

The selected model first, then the other models its [`models()`](model-provider.md#model-and-modelprofile) lists on the same connection. A model without `models()` lists only itself.

### model.switch()

```ts
model.switch(model: ModelSelection, modelOptions?: ModelOptionsFor<typeof model>): Promise<void>
```

Selects another model for future input. `model` is a [`ModelSelection`](model-provider.md#modelselection): a bare ID keeps the provider and connection, `providerId/modelId` changes provider, a model object is used as is. `modelOptions` (typed by [`ModelOptionsFor`](model-provider.md#modeloptionsmap)) are applied over the destination's defaults and replace earlier overrides.

It throws `UnsupportedOption` for connection or request fields in `modelOptions`, such as `apiKey` or `messages`. A switch that changes nothing does nothing.

### model.setEffort()

```ts
model.setEffort(level: string): Promise<void>
```

Maps an effort level to provider options. Throws `UnsupportedOption` if the provider has no effort mapping.

## thread

Methods that take a `ThreadTarget` (`{ threadId?: string }`) act on the selected Thread when `threadId` is omitted. Returned `Thread` handles read history and records; see [Thread](thread.md). `Thread` below is `AgentThread<typeof agent>`: its interrupts and tool executions read as the Agent's typed views.

Thread fork, rename and delete gates can veto with `OperationDenied`; see [decisions](decisions.md).

### thread.create()

```ts
thread.create(options?: SessionThreadOptions): Promise<Thread>
```

Creates and selects a Thread. `SessionThreadOptions`: `id`, `title`, `messages` (`readonly MessageData[]`), `metadata`. Other keys throw `InvalidConfiguration`. Throws `SessionBusy` while work is running or input is queued.

### thread.switch()

```ts
thread.switch(id: string): Promise<Thread>
```

Selects an existing Thread in scope. A `session.thread.before-switch` hook can veto it. Throws `SessionBusy` while work is running or input is queued.

### thread.get()

```ts
thread.get(id: string): Promise<Thread | null>
```

A Thread handle in scope, without selecting it.

### thread.getId()

```ts
thread.getId(): string | null
```

The selected Thread ID.

### thread.list()

```ts
thread.list(options?: PageOptions): Promise<Page<ThreadInfo>>
```

Threads in scope that this Agent created or forked. Accepts `limit` and `cursor`.

### thread.rename()

```ts
thread.rename(title: string, target?: ThreadTarget): Promise<void>
```

Sets the Thread title.

### thread.fork()

```ts
thread.fork(options?: ForkOptions & ThreadTarget): Promise<Thread>
```

Copies a Thread. `ForkOptions`: `id`, `atCheckpointId` or `atMessageId`, `metadata`, `threadId`. Does not select the fork. A fork point must not contain unresolved tool calls (`UnsafeForkPoint`).

```ts
const fork = await session.thread.fork({ id: "conversation-42-copy" });
```

### thread.delete()

```ts
thread.delete(target?: ThreadTarget): Promise<void>
```

Soft-deletes a Thread. Deleting the selected Thread clears the selection.

### thread.purge()

```ts
thread.purge(target?: ThreadTarget): Promise<void>
```

Permanently deletes a Thread.

### thread.getHistory()

```ts
thread.getHistory(options?: HistoryOptions & ThreadTarget): Promise<HistoryPage>
```

Messages of a Thread. Options: `limit`, `cursor`, `atCheckpointId`, `threadId`.

```ts
const page = await session.thread.getHistory({ limit: 20 });
```

## Related

- [Sessions guide](../docs/sessions/index.md)
- [Streaming guide](../docs/agents/streaming.md)
- [Controller](controller.md)
- [Thread](thread.md)
- [Events and hooks](events-and-hooks.md)
