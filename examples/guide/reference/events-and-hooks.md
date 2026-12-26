---
title: Events and hooks
description: Every built-in event with its kind and payload, and the order a run emits them.
---

# Events and hooks

Reference for the built-in events a plugin can hook. For how to write a plugin, read [Plugins and hooks](../plugins/plugins-and-hooks/index.md); how the four kinds behave is in [Hook kinds](plugin.md#hook-kinds). Decision values are listed in [Decisions](decisions.md).

Event names are strings. Import the grouped constants (`stream`, `turn`, `model`, `tool`, `thread`, `session` and others) from `@beavory/core` for autocomplete: `thread.beforeDelete === "thread.before-delete"`. Ungrouped names are `ready`, `shutdown`, `diagnostic` and `state.changed`.

Kinds: N is a notification, T a transformation, D a decision, B a barrier. A transformation returns a replacement payload of the same type.

Every event has a `type` and a `payload`, plus a `timestamp` and identity fields such as `streamId` and `threadId`. Execution events also carry `handleId`, and every event carries `sequence` except the `stream.error` sent when an execution fails before it starts. `sequence` never goes down within one handle (`handleId`), but it is not a count or a unique ID: it can skip numbers, because hook-only events use them too, and it can repeat, because `state.changed` shares the number of the event that caused it. The first event you receive need not be 1, and a resume or recover runs on a new handle whose numbers start again. To order events, use `handleId` and `sequence` together with arrival order. Events of a Session itself, such as `session.*`, have no `handleId` and a separate counter per Session. Checking `event.type` narrows `payload` in TypeScript. `agent.stream()` and `session.subscribe()` deliver the same events. For how to consume them, see the [Streaming guide](../docs/agents/streaming.md).

## Order of a run

A typical single-turn run with a tool call emits events in this order:

```text
input.prepare -> stream.started -> input.received -> stream.before
  -> turn.start
  -> model.select -> context.prepare
  -> model.start -> provider.request
  -> text.* / reasoning.* / tool.call.*  and model.usage -> model.response
  -> message.prepare -> message.committed -> model.end
  -> for each tool call: tool.prepare -> tool.before -> tool.start
       -> tool.progress* -> tool.result -> message.prepare -> message.committed -> tool.end
  -> turn.end -> turn.decision
  -> next turn, or stream.end
```

`model.error` and `model.recover` run when a model attempt fails. `stream.error`, `stream.suspended`, `stream.resumed`, `stream.cancel` and `checkpoint.committed` fire when they occur. `message.committed` and `checkpoint.committed` fire after the message or checkpoint is stored. A standalone Agent stores a checkpoint only when it suspends, and after that for a signal sent while it waits, for each answer and for the end: `checkpoint.committed` fires only then, and `message.committed` fires when the message joins the history. `turn.start` and `turn.end` do not wait for a checkpoint of their own. Treat the order as a guide: handlers should rely on payload ids, not on neighbours.

### After a crash

`recover` continues from the last checkpoint, so a hook can run again for the same step, and a notification can be missing:

| | Events |
| --- | --- |
| Can run again | `stream.before`, `turn.start`, `turn.end`, `turn.decision`, `model.select`, `context.prepare`, `tool.prepare`, `tool.before`, `tool.result`, `message.prepare`, `model.recover` (if it had not decided), `tool.start` (if the tool's `recovery` answered `safeToRetry`) |
| Run again only for a new model call: when `model.recover` returns `retry`, or when you recover a `failed` answer | `provider.request`, `model.start`, `model.response`, `model.usage`, and the `text.*`, `reasoning.*` and `tool.call.*` events of the reply |
| Not asked again once a decision is stored, also with a new `context` | `stream.before`, `model.select` (unless you pass a `model`), `turn.decision`, `tool.before`, `model.recover` |
| Can be missing | `stream.started`, `input.received`, `model.start`, `message.committed`, `model.end`, `model.error`, `tool.start`, `tool.end`, `turn.end` of a turn that was cut off, `checkpoint.committed`, `stream.end` |

The table in [Recover after a crash](../docs/sessions/errors-and-retries.md#recover-an-answer) shows which hooks follow which checkpoint. For a complete count, read the stored records instead of counting events. After a lost `stream.end`, read the stored Stream: `recover` rejects an ended answer with `AlreadyTerminal`, unless it `failed`.

## Runtime

| Event | Kind | Payload |
| --- | --- | --- |
| `ready` | N | `{ agentId }` |
| `shutdown` | B | `{}` |
| `diagnostic` | N | `{ error: ErrorInfo }` |
| `state.changed` | N | `{ state: RuntimeState }` |

`state.changed` carries a complete render snapshot (fields in [Session `state.get()`](session.md#stateget)). Its `messages` already include the in-progress assistant draft, also exposed as `currentMessage`, so render `messages` without appending `currentMessage`. Draft parts carry a UI-only `status` (`streaming`, `completed` or `interrupted`). Snapshots are for display: never send one to a provider or save it as history. They never cause storage writes. A stream reader keeps only the latest undelivered `state.changed`, so a slow renderer skips intermediate snapshots.

## Session

| Event | Kind | Payload |
| --- | --- | --- |
| `session.created` | N | `{ model }` |
| `session.closed` | N | `{}` |
| `session.model.before-change` | D | `{ previous, model, previousOptions?, options? }` |
| `session.model.changed` | N | `{ previous, model, previousOptions?, options? }` |
| `session.thread.before-switch` | D | `{ previousThreadId: string \| null, threadId }` |
| `session.thread.switched` | N | `{ previousThreadId: string \| null, threadId }` |
| `session.input.queued` | N | `{ receipt: { streamId, threadId } }`; `streamId` is the id the input's execution will have |
| `session.input.discarded` | N | `{ receipt: { streamId, threadId }, cause }`; `cause` is `DiscardCause`: `closed`, `cancelled`, `failed`, `stopped` or `interrupted` (`DISCARD_CAUSE`) |

## Thread

| Event | Kind | Payload |
| --- | --- | --- |
| `thread.prepare` | T | `CreateThreadOptions`; on a fork `{ id?, scope, metadata? }`, and a returned `title`, `instructions` or `messages` is dropped |
| `thread.started` | N | `ThreadInfo`, of a new Thread or a fork |
| `thread.before-fork` | D | `{ threadId, options }` |
| `thread.forked` | N | `{ threadId, forkedThreadId }` |
| `thread.before-rename` | D | `{ threadId, title }` |
| `thread.renamed` | N | `{ threadId, title }` |
| `thread.before-delete` | D | `{ threadId, permanent }` |
| `thread.deleted` | N | `{ threadId, permanent }` |

## Input and stream

| Event | Kind | Payload |
| --- | --- | --- |
| `input.prepare` | T | `{ messages, handled?: { output }, rejected?: ErrorInfo }` |
| `input.received` | N | `{ messages }` |
| `stream.before` | D | `{ input }` |
| `stream.started` | N | `{ model, checkpointId, startedAt, structuredOutput }`; `structuredOutput` is `null` without an `outputSchema`, `"object"` with one, and `"wrapped"` when its root is not an object (`STRUCTURED_OUTPUT` holds both; the model writes `{ "value": ... }`, with the key `OUTPUT_WRAPPER_KEY`, which `RuntimeState.output` unwraps); with a non-null value `RuntimeState.output` streams partial values |
| `stream.end` | N | `StreamOutcome`: `{ threadId, streamId, status: StreamOutcomeStatus, reason, startedAt, endedAt, messages, text, tools, output, usage, interrupt, error }`, the object `agent.generate()` returns (see [StreamOutcome](agent.md#streamoutcome)) |
| `stream.error` | N | `{ target?: "execution" \| "consumer", error, lastKnownCheckpointId, persistedStatus: StreamStatus \| null, startedAt: string \| null, endedAt: string \| null }` |
| `stream.suspended` | N | `StreamOutcome & { checkpointId }` with `status: "suspended"`, `endedAt: null` and the pending `interrupt` |
| `stream.resumed` | N | `{ checkpointId, interruptId, reason: ResumeReason, structuredOutput }`; `ResumeReason` is `response` or `recovery` (`RESUME_REASON`); `structuredOutput` as on `stream.started` |
| `stream.cancel` | N | `{ reason }` |

An execution that fails after it started ends with `stream.end` whose `status` is `"failed"` and whose `error` is set. `stream.error` with `target: "execution"` reports a failure Beavory could not record as a normal end, such as an execution that could not be admitted or a rejected resume answer (`InvalidData`).

A consumer `stream.error` (`target: "consumer"`) detaches delivery to one viewer and does not fail the execution. Each reader buffers at most 512 events or 4 MiB (a pending `state.changed` does not count toward the size); beyond that it receives this event with the code `ConsumerTooSlow` and no further events, while the execution keeps running. Read quickly and move heavy work out of the loop. A stream accepts one reader; a second `for await` throws `ConsumerAlreadyAttached`.

`stream.end.usage` is a [`UsageSummary`](agent.md#usagesummary).

## Turn and context

| Event | Kind | Payload |
| --- | --- | --- |
| `turn.start` | N | `{ turnId, index, startedAt }` |
| `turn.end` | N | `{ turnId, usage, startedAt, endedAt }` |
| `turn.decision` | D | `{ turnId, hadTools }` |
| `context.prepare` | T | `ModelRequest` |

`context.prepare` changes what the model sees; it does not rewrite stored history.

## Model and provider

| Event | Kind | Payload |
| --- | --- | --- |
| `model.select` | D | `{ model }` |
| `provider.request` | T | `ProviderRequest` |
| `model.start` | N | `{ attemptId, model, request?, turnId?, parentToolExecutionId?, purpose, startedAt }` |
| `model.response` | T | `ModelResponse` |
| `model.usage` | N | `{ attemptId, usage, purpose }` |
| `model.end` | N | `{ attemptId, response, purpose, startedAt, endedAt }` |
| `model.error` | N | `{ attemptId, error, purpose, startedAt, endedAt }` |
| `model.recover` | D | `{ attemptId, error }` |

`purpose` is `"primary"` or `"auxiliary"`, so tracing can tell an agent's own calls from helper calls such as compaction.

## Messages and parts

| Event | Kind | Payload |
| --- | --- | --- |
| `message.prepare` | T | `MessageData` |
| `message.committed` | N | `{ message, checkpointId }` |
| `text.start`, `reasoning.start` | N | part identity and timing |
| `text.delta`, `reasoning.delta` | N | part identity and `delta` |
| `text.end`, `reasoning.end` | N | part identity, timing, `endedAt`, `status` (`completed` or `interrupted`), `text` |
| `tool.call.start` | N | part identity, timing, `toolCallId`, `toolName`. The model is writing a tool call; nothing has run yet. An adapter emits it once it knows both. |
| `tool.call.end` | N | part identity, timing, `endedAt`, `status`, `toolCallId`, `toolName`; when completed also `arguments` |

Part identity is `messageId`, `partId` and `partIndex`; timing is `startedAt` and `boundary` (`"provider"` or `"observed"`). Every part event also carries `attemptId`, `purpose` and `parentToolExecutionId` (`string | null`). Reasoning events contain whatever reasoning the provider exposes, which may be none.

## Tools and checkpoints

| Event | Kind | Payload |
| --- | --- | --- |
| `tool.prepare` | T | `{ tool, toolCallId, toolExecutionId, arguments }` |
| `tool.before` | D | `{ tool, toolCallId, toolExecutionId, arguments }` |
| `tool.start` | N | `{ toolExecutionId, toolCallId, toolName, turnId, arguments, startedAt }` |
| `tool.progress` | N | `{ toolExecutionId, toolCallId, toolName, progress }` |
| `tool.result` | T | `MessageData` |
| `tool.end` | N | `{ toolExecutionId, toolCallId, toolName, status: ToolExecutionStatus, result, output: JsonValue \| null, error: ErrorInfo \| null, startedAt: string \| null, endedAt: string \| null }` |
| `checkpoint.committed` | N | `{ checkpointId, revision }` |

`checkpointId` in any event names the last checkpoint that was stored. For a standalone Agent that has not suspended, that is the one its Thread was created with.

`tool.end` carries `error` when the tool failed; the model still receives `result`. `output` is the value the tool returned after `outputSchema` parsing (the JSON value without a schema), and `null` for a `ToolMessage` result, a failure or a cancelled call. There is no separate `tool.error` event.

- When the model asks for several tools in one turn, their `tool.end` events arrive after every call in that turn has finished, in call order.
- A call that a hook denies, or whose arguments fail the schema, gets no `tool.start`.
- When the run is cancelled, calls that had not started end with `tool.end` status `"cancelled"`. When it stops or fails, calls still open get no `tool.end`.
