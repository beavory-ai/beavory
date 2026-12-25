---
title: Thread
description: A Thread handle reads one conversation's history, checkpoints, snapshot, interrupts and execution records.
---

# Thread

A `Thread` is a read handle on one stored conversation: its message history, checkpoints and execution records. Get one from a [Session](session.md): `session.thread.create()`, `switch()`, `get()` and `fork()` return a `Thread`. There is no public constructor. A Session of a typed Agent returns an `AgentThread<typeof agent>`, whose interrupts and tool executions read as the Agent's typed views (`InterruptOf`, `ToolExecutionOf`); see [Types from your Agent](agent.md#types-from-your-agent).

Changing a Thread (create, rename, fork, delete) goes through `session.thread`. Creating or forking a Thread with an ID that already exists throws `RegistrationConflict`, and so does a create that races another create of the same ID while that one holds the Thread's lease; if that other create then fails, no Thread has the ID and you can retry once its lease is released, or after the lease expires (30 seconds) if that create crashed. The error message then reads `Thread ID is taken or being created`. Every read is filtered by the Thread's scope, and throws `ThreadNotFound` if the Thread no longer matches.

## Usage example

```ts
const thread = await session.thread.get("conversation-42");
if (!thread) throw new Error("Thread not found");

const history = await thread.getHistory({ limit: 20 });
const checkpoints = await thread.listCheckpoints({ limit: 10 });
const failedTools = await thread.listToolExecutions({ status: "failed" });
console.log(history.items.length, checkpoints.items.length, failedTools.items.length);
```

## Properties

| Name | Type | Description |
| --- | --- | --- |
| `id` | `string` | Thread ID. |

## Pagination

List methods return `Page<T>`:

```ts
interface Page<T> {
  items: readonly T[];
  nextCursor: string | null;
}
```

They accept `PageOptions`: `limit` (default 50, 1 to 200) and `cursor` (a previous `nextCursor`).

## Methods

### scope()

```ts
scope(): Scope
```

The Thread's scope.

### getHistory()

```ts
getHistory(options?: HistoryOptions): Promise<HistoryPage>
```

Thread messages as [`Message`](messages.md) instances. Pages run from the newest messages back. `HistoryOptions` adds `atCheckpointId` to read history as it was at that checkpoint. `HistoryPage` adds `checkpointId` and `revision` to `Page<Message>`.

### snapshot()

```ts
snapshot(): Promise<Checkpoint & { activeStreamId: string | null; currentCheckpointId: string; usage: UsageSummary }>
```

The current checkpoint, the active execution's Stream ID (or `null`) and total model usage for the Thread. `activeStreamId` stays set while an execution is running, suspended or left unfinished by a crash; pass it to [`session.recover()`](session.md#recover).

### getCheckpoint()

```ts
getCheckpoint(id: string): Promise<Checkpoint | null>
```

One checkpoint of this Thread, or `null`. A `Checkpoint` has `id`, `threadId`, `parentCheckpointId`, `revision`, `createdAt`, `state` (messages, metadata, plugin state), `execution` and `cause`.

### listCheckpoints()

```ts
listCheckpoints(options?: PageOptions): Promise<Page<CheckpointInfo>>
```

Checkpoint summaries, oldest first. To fork from the latest checkpoint, take the last item of the last page.

| `CheckpointInfo` field | Type | Description |
| --- | --- | --- |
| `id`, `threadId` | `string` | |
| `revision` | `number` | Thread revision at this checkpoint. |
| `createdAt` | `string` | ISO time. |
| `cause` | `CheckpointCause` | Why it was written, such as `InputCommitted` or `Suspended`. |
| `forkable` | `boolean` | Whether `session.thread.fork({ atCheckpointId })` can start here. |
| `unsafeReason` | `string \| null` | Why it is not forkable, such as `UnresolvedToolCalls`. |

### getStream()

```ts
getStream(id: string): Promise<StreamRecord | null>
```

One execution record by Stream ID.

### listStreams()

```ts
listStreams(options?: ExecutionListOptions<StreamStatus>): Promise<Page<StreamRecord>>
```

Executions of this Thread.

### listTurns()

```ts
listTurns(options?: ExecutionListOptions<TurnStatus>): Promise<Page<TurnRecord>>
```

Turns of this Thread's executions.

### listModelAttempts()

```ts
listModelAttempts(options?: ExecutionListOptions<ModelAttemptStatus>): Promise<Page<ModelAttemptRecord>>
```

Model requests made on this Thread.

### listToolExecutions()

```ts
listToolExecutions(options?: ExecutionListOptions<ToolExecutionStatus>): Promise<Page<ToolExecutionOf<typeof agent>>>
```

Tool calls run on this Thread. A `ToolExecutionRecord` holds `result` (the message the model received) and `output`: the value the tool returned after `outputSchema` parsing, or `null` for a `ToolMessage` result, a failure or a suspension. From a typed Agent's Session, records are narrowed by `toolName` and `output` is the tool's `outputSchema` output.

### Execution lists

The four lists above take the same options and return one page of records.

#### ExecutionListOptions

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `status` | `StreamStatus`, `TurnStatus`, `ModelAttemptStatus`, `ToolExecutionStatus` or `InterruptStatus`, matching the list | | Only records with this status. |
| `limit` | `number` | `50` | Page size, 1 to 200. |
| `cursor` | `string` | | `nextCursor` from the previous page. |

Any other key throws `InvalidConfiguration`.

A `StreamRecord` has `id`, `threadId`, `scope`, `status`, `reason`, `triggerMessageId`, `outputMessageIds`, `startedAt`, `endedAt`, `durationMs`, `error`, `directUsage`, `output` and, for an execution that an Agent's own call runs, `directAgentId`: the ID of that Agent, absent when a Session runs it. `StreamStatus` is one of `pending`, `running`, `suspended`, `interrupted`, `completed`, `stopped`, `failed` or `cancelled`. `TurnStatus` is `running`, `completed`, `stopped`, `failed` or `cancelled`; `ModelAttemptStatus` is `running`, `succeeded`, `failed`, `cancelled` or `interrupted`; `ToolExecutionStatus` is `pending`, `suspended`, `resuming`, `running`, `succeeded`, `failed`, `denied`, `cancelled` or `interrupted`. Each has an `as const` object of the same values (`STREAM_STATUS`, `TURN_STATUS`, `MODEL_ATTEMPT_STATUS`, `TOOL_EXECUTION_STATUS`).

### getInterrupt()

```ts
getInterrupt(id: string): Promise<InterruptOf<typeof agent> | null>
```

One interrupt, such as a suspended tool's request.

### listInterrupts()

```ts
listInterrupts(options?: ExecutionListOptions<InterruptStatus>): Promise<Page<InterruptOf<typeof agent>>>
```

Interrupts of this Thread. An `InterruptRecord` has `id`, `streamId`, `checkpointId`, `payload`, `responseJsonSchema`, `status`, `response`, `createdAt` and `resolvedAt`, among others; from a typed Agent's Session, `InterruptOf` narrows `payload` and `response` by `definitionId`. `InterruptStatus` is `pending`, `resolved` or `cancelled` (`INTERRUPT_STATUS`). `revision` is the Thread's revision when the request was made or, once answered, when it was answered; for a standalone Agent it counts only stored checkpoints, not every step.

### dispose()

```ts
dispose(): Promise<void>
```

Invalidates this handle. Later calls throw `Disposed`. Stored data is not changed.

## Related

- [State and checkpoints guide](../docs/state-and-checkpoints.md)
- [Sessions and threads guide](../docs/sessions-and-threads.md)
- [Session](session.md)
- [Messages](messages.md)
