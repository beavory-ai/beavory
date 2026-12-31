---
title: Storage
description: MemoryStorage, the AgentStorage and StorageBackend contracts a Controller writes to, the storage conformance suite and helpers for authors of a storage.
---

# Storage

A storage is where Beavory keeps what must outlive a call. `MemoryStorage` is the default; [`LibsqlStorage`, `PostgresqlStorage` and `MongoDBStorage`](databases.md) keep it in your database. Give one to `Beavory`, a [`Controller`](controller.md), a [`Graph`](graph.md) or [`Evals`](evals.md) as `storage`; see [Choose storage](../docs/storage.md#choose-storage).

Application code rarely reads a storage directly: read state through [Session](session.md) and [Thread](thread.md). The rest of this page is for authors of a storage and for tests.

## Usage example

```ts
import { MemoryStorage, type AgentStorage, type StorageBackend } from "@beavory/core";
import { storageConformance } from "@beavory/core/testing/storage-conformance";

class MyStorage implements AgentStorage {
  #state?: Promise<StorageBackend>;
  constructor(private readonly open: () => Promise<StorageBackend>) {}
  state() {
    return this.#state ??= this.open(); // opened once, shared by every Controller
  }
}

// In a Vitest file: the same checks every built-in storage passes.
storageConformance("memory", () => new MemoryStorage().state());
```

## AgentStorage

```ts
interface AgentStorage {
  state(): Promise<StorageBackend>;
}
```

What a Controller needs of a storage. `initialize()` calls `state()`; return the same backend to every caller. A storage for graph runs or evals has the methods of [`GraphStorage`](graph.md#graphstorage) or [`EvalStorage`](evals.md#evalstorage); one object can have all three.

## MemoryStorage

```ts
new MemoryStorage(options?: { clock?: Clock })
```

Keeps everything in this process: conversations, graph runs and evals of all that get the same instance. It is lost when the process stops. The backend's `id` is `"memory"` and its capabilities are `{ durable: false, atomicCommit: true, coordination: "single-process" }`. `clock` sets the time used for records and leases (default: system time).

## StorageBackend

| Member | Type | Description |
| --- | --- | --- |
| `id` | `string` | Backend name, saved on storage errors as `backendId`. |
| `capabilities` | `{ durable: boolean; atomicCommit: true; coordination: "single-process" \| "multi-process" }` | `durable` is true when data survives a restart. A commit must be atomic (`atomicCommit`). `multi-process` means leases work across processes. |
| `threads` | [`ThreadStore`](#threadstore) | Thread heads. |
| `checkpoints` | [`CheckpointStore`](#checkpointstore) | Checkpoints and message history. |
| `executions` | [`ExecutionStore`](#executionstore) | Stream, turn, model attempt, tool execution and interrupt records. |
| `commits` | [`CommitPort`](#commitport) | Atomic checkpoint writes. |
| `ownership` | [`OwnershipPort`](#ownershipport) | Leases that give one process the right to write a Thread. |
| `sessions` | [sessions](#sessions) | Session records. |
| `ownedState` | [ownedState](#ownedstate) | Plugin state owned by an Agent or Session. |
| `records` | `RecordStore` | Independent records, untyped: `append({ id?, namespace, scope?, data })`, `get(namespace, id, query?)`, `list({ namespace, ... })` with JSON `data`. Plugins and applications use the typed facade on top of it, [`storage.records`](plugin.md#storagerecords) or `createRecords(backend.records)`, which validates with a `defineRecord` schema. |
| `close()` | `Promise<void>` | Releases resources and is idempotent; later calls on every port reject `Disposed`. Calls already running are neither interrupted nor awaited, so end your connection only after they settle. Database backends leave your connection open. Beavory never calls it, because several Controllers can share one storage; it is for tests and scripts that open a backend themselves. |

The Controller wraps every port so a thrown error is marked with `source: "storage"`. Throw `BeavoryError` with the codes below so callers can tell conflicts from outages; any other error is treated as a storage failure.

Every read that takes a `StateQuery` (`{ scope?: Scope }`) must return only rows whose scope contains every key and value of `scope`. List methods return `Page<T>` (`{ items, nextCursor }`) and accept `PageOptions` (`limit` 1 to 200, default 50, and `cursor`). A cursor must only be valid for the query that produced it.

### ThreadStore

```ts
get(id: string, options?: { includeDeleted?: boolean }): Promise<ThreadInfo | null>
page(query: StateQuery & PageOptions & { agentId?: string }): Promise<Page<ThreadInfo>>
list(query?: StateQuery): Promise<readonly ThreadInfo[]>
purge(id: string, query?: StateQuery): Promise<void>
```

Only `get` takes `includeDeleted`; `page` and `list` always skip soft-deleted Threads. `page` and `list` return Threads in `query.scope` ordered by `createdAt`, then `id`, both by code point. With `agentId`, `page` returns only the Threads of that Agent. `purge` deletes a Thread and its checkpoints and records for good. It throws `ThreadNotFound` outside `query.scope`, `ThreadNotDeleted` if the Thread is not soft-deleted first, `ThreadBusy` while it has an active execution or a live lease, and `ThreadReferenced` while a fork still points at it.

`ThreadInfo` has `id`, `agentId`, `scope`, `metadata`, `revision`, `currentCheckpointId`, `activeStreamId`, `createdAt`, `updatedAt`, `parentThreadId`, `sourceCheckpointId` and `deleted`. `agentId` is the Agent that created or forked the Thread, or `null` when its first commit named none.

### CheckpointStore

```ts
get(id: string, options?: { messages?: boolean }): Promise<Checkpoint | null>
list(threadId: string): Promise<readonly Checkpoint[]>
page(threadId: string, options: PageOptions): Promise<Page<CheckpointInfo>>
history(threadId: string, options: HistoryOptions, query?: StateQuery): Promise<HistoryDataPage>
```

`get` with `messages: false` returns the checkpoint with an empty `state.messages` and must not read the messages, so its cost does not grow with the conversation. `page` returns summaries with `forkable` and `unsafeReason`, as `checkpointSafety()` gives them for the whole checkpoint. `history` returns stored messages of the current checkpoint, or of `options.atCheckpointId`, newest page first; it throws `ThreadNotFound` for a deleted Thread or one outside `query.scope`, and `CheckpointNotFound` for an unknown checkpoint. `HistoryDataPage` adds `checkpointId` and `revision` to `Page<MessageData>`.

A [`Checkpoint`](thread.md#getcheckpoint) holds `state` (`ThreadState`: `instructions`, `scope`, `metadata`, `messages`, `pluginStates`), `execution` (an `ExecutionPosition`, or `null` when idle) and `cause` (`CheckpointCause`). `ExecutionPosition` records where a running execution is: its `ExecutionPhase`, budgets (`StreamBudgetState`: the `turns`, `modelAttempts`, `toolCalls` and `outputRetries` used so far and the `limits`, a `StreamLimits` with `maxTurns`, `maxModelAttempts`, `maxToolCalls` and `outputRetries`), pending tools and interrupt, the decision `HandlerCursor` and the `RegistrationRequirement`s it needs to continue, plus `context` (the admitted context, or `null`), `disabledTools` (only when the call gave some) and `output` (`ExecutionOutput`: the JSON Schema sent for the `outputSchema` (`jsonSchema`), `wrapped` (whether a non-object root was sent as `{ value }`) and their `fingerprint`, or `null` without one; a Zod schema cannot be stored). Backends store it as JSON and never interpret it.

### ExecutionStore

```ts
get<K extends RecordKind>(kind: K, id: string, options?: { threadId?: string; atCheckpointId?: string }): Promise<RecordTypes[K] | null>
page<K extends RecordKind>(kind: K, threadId: string, query: RecordQuery): Promise<Page<RecordTypes[K]>>
listRecords<K extends RecordKind>(kind: K, threadId: string, options?: { atCheckpointId?: string }): Promise<readonly RecordTypes[K][]>
listStreams(query: StreamsQuery): Promise<Page<ListedStream>>
```

Records are versioned with checkpoints: reads see them as of the current checkpoint or `atCheckpointId`. `RecordKind` is `"streams"`, `"turns"`, `"model_attempts"`, `"tool_executions"` or `"interrupts"`; `RecordTypes` maps each to its record type ([`StreamRecord`](thread.md#getstream), `TurnRecord`, `ModelAttemptRecord`, `ToolExecutionRecord`, `InterruptRecord`). `StreamRecord.output` is the parsed structured output of a stream that completed with an `outputSchema`, and `null` otherwise. `RecordQuery` filters by `streamId`, `turnId` and `status` (a plain string; `Thread.list*()` narrows it to the record kind's status union), and adds `atCheckpointId` and paging.

### CommitPort

```ts
commit(batch: CommitBatch, lease: Lease): Promise<CommitReceipt>
lookupCommit(commitId: string): Promise<CommitReceipt | null>
```

`commit` checks a `CommitBatch` and makes its checkpoint the Thread's new head in one atomic step. A refused commit writes nothing.

| `CommitBatch` field | Description |
| --- | --- |
| `commitId` | Idempotency key. The same ID with the same content returns the first receipt; different content throws `CommitConflict`. |
| `threadId`, `expectedRevision` | The Thread and the revision it must have. `0` creates the Thread. |
| `checkpoint` | The new checkpoint, with `revision` = `expectedRevision + 1` and `parentCheckpointId` = the current head. Its `state` has no `messages`. |
| `messages` | The change of the history, `{ keep, append, openToolCalls }`: the new checkpoint has the first `keep` messages of its parent, then `append`. `openToolCalls` is `true` when that whole history leaves a tool call without a result. A new Thread and a fork use `keep: 0`. Reading a checkpoint returns the full history. |
| `records` | Execution records to add or replace. Two entries with the same `kind` and `id` throw `InvalidData` (`details.target` `"record"`, one `records.<index>.id` issue per later duplicate) before anything is written. |
| `lineage` | For a fork: `parentThreadId` and `sourceCheckpointId`. |
| `agentId` | On the commit that creates the Thread: its Agent. Later commits leave it out and the Thread keeps the first value. |
| `deleteThread` | `true` soft-deletes the Thread. |

`commit` returns `{ commitId, threadId, revision, checkpointId }`. After an error other than `CommitConflict`, Beavory calls `lookupCommit` to find a commit whose answer was lost.

- The receipt is checked first: repeating a stored commit returns its receipt, even when the lease was lost or the Thread moved on since. Compare the content with `commitFingerprint()`, stored with the receipt.
- `CommitConflict` must mean that this batch was not stored: on a unique violation of the commit ID, read the stored receipt and compare its fingerprint before throwing.
- The batch may change after the call: take a snapshot before the first `await`, then call `validateBatch()` on it. Do not rely on the caller to have done so.
- It throws `OwnershipLost` if the lease is expired, replaced, released or for another Thread. The stored lease decides: ignore the `expiresAt` of the argument.
- It throws `CommitConflict` if the commit ID was used for other content, the head moved, the Thread is soft-deleted (also at the right revision), the parent is not the current checkpoint, the checkpoint ID exists, `keep` is more than the parent's message count, or the checkpoint names a stream or interrupt record that does not exist.
- It throws `InvalidConfiguration` for a record whose `kind` is not a `RecordKind`, as the reads of `executions` do.
- It may accept or refuse, with `CommitConflict`, an appended message whose id is among the kept ones: Beavory checks this before it commits, so a backend need not.
- It throws `ThreadNotFound` if a fork's source Thread is gone or soft-deleted, or if the source checkpoint is missing or belongs to another Thread.
- Soft-deleting a Thread clears it from Sessions that select it.
- `openToolCalls` of the batch says whether the whole new history leaves a tool call without a result. Store it with the checkpoint: `CheckpointInfo.forkable` is its opposite, and `unsafeReason` is `"UnresolvedToolCalls"` when it is `true`, otherwise `null`.

`validateBatch()` and `buildThreadInfo()` implement the shared parts; see [helpers](#helpers-for-backend-authors).

Stored text may not hold U+0000 or a lone UTF-16 surrogate: not every database can store them unchanged (PostgreSQL rejects both, and UTF-8 drivers replace lone surrogates). Core rejects them before a backend sees them, for every kind of stored data, so every backend behaves the same: in a message `validateBatch()` throws `InvalidMessage`; anywhere else in a commit, in an independent record (`prepareStoredRecord()`), in a Session (`validateSession()`) or in owned plugin state, the error is `InvalidData`. A valid surrogate pair, such as an emoji, is stored as is. Text that a tool returns or a model writes is the exception: Beavory replaces its lone surrogates with U+FFFD before recording it, and a tool result that still holds unstorable data fails that tool with `InvalidToolResult`.

### OwnershipPort

```ts
acquire(request: { threadId: string; ownerToken: string; ttlMs: number }): Promise<Lease>
renew(lease: Lease, ttlMs: number): Promise<Lease>
release(lease: Lease): Promise<void>
```

A `Lease` is `{ threadId, ownerToken, fencingToken, expiresAt }`. `acquire` throws `OwnerActive` while another lease is live; otherwise it returns a lease with a fencing token higher than any before it, even after a purge. `renew` throws `OwnershipLost` for an expired or replaced lease, and must use exactly that code: a running execution stops at once only on `OwnershipLost`. It treats any other `renew` error as transient, keeps running and retries every 2 seconds, and stops with `OwnershipLost` only when no renew succeeded by 5 seconds before the lease expires. A backend that reports a lost lease with another code keeps a dead execution running until then. `release` ignores a lease that is no longer current. A `ttlMs` that is not a positive number throws `InvalidConfiguration`.

### sessions

```ts
get(id: string, query?: StateQuery): Promise<SessionRecord | null>
page(query: StateQuery & PageOptions & { agentId: string }): Promise<Page<SessionRecord>>
compareAndSet(value: SessionRecord, expectedRevision: number): Promise<void>
```

`compareAndSet` writes a Session only if its stored revision is `expectedRevision` (`0` for a new Session) and `value.revision` is one higher. In the same atomic step it checks that the selected Thread exists, is not deleted and matches the Session scope. `validateSession()` performs these checks and throws `CommitConflict`, `InvalidConfiguration` (a changed `agentId`, `scope` or `createdAt`) or `ThreadNotFound`. The `SessionRecord` fields are listed under [`listSessions()`](controller.md#listsessions).

### ownedState

```ts
get(key: { ownerType; ownerId; pluginId; namespace }): Promise<PluginStateSnapshot | null>
compareAndSet(state: PluginStateSnapshot, expectedRevision: number): Promise<void>
```

Stores plugin state owned by an `"agent"` or `"session"`. Other owner types throw `InvalidConfiguration`: their state lives in checkpoints. A revision mismatch throws `CommitConflict`. A `PluginStateSnapshot` has `pluginId`, `namespace`, `ownerType`, `ownerId`, `version`, `revision` and `data`.

## storageConformance()

```ts
import { storageConformance, initialBatch } from "@beavory/core/testing/storage-conformance";

storageConformance(name: string, factory: () => Promise<StorageBackend>): void
initialBatch(threadId?: string): CommitBatch
```

Registers a Vitest `describe(name)` block that checks the behavior above: Session selection checks, owned state compare-and-set and key isolation, Thread paging and listing by scope in creation order, record paging and isolation, independent records (including rows read the same through the typed `createRecords` facade and the raw port), interrupt records, commit idempotency, `RegistrationConflict` for a duplicate or racing Thread ID, `InvalidData` for duplicate records in one batch, `InvalidConfiguration` for an unknown record kind, fencing and lease takeover, rejection of U+0000 and lone surrogates in every kind of stored data, racing commits, refused commits that write nothing, a fingerprint over the whole batch, a backend that validates by itself, the history read back from each change, which checkpoints can be forked, forks at safe points and their lineage, purge rules, and an idempotent `close()` after which every port method rejects `Disposed`. `factory` must return a new, empty backend for each test; each test closes it. Requires `vitest` as a dev dependency.

`initialBatch(threadId = "t1")` returns a valid first `CommitBatch` for a Thread with scope `{ userId: "u" }`, for your own backend tests.

## Helpers for backend authors

Exported from `@beavory/core` so backends and packages share one implementation. Application code does not need them.

| Helper | Description |
| --- | --- |
| `validateBatch(batch)` | Checks a `CommitBatch` before writing: JSON without U+0000 or lone surrogates, revisions, checkpoint schema and the appended messages. Rules over the whole history (unique message ids, matched tool results) are checked by Beavory before it commits, because a batch holds only the change. |
| `buildThreadInfo(batch, head, stream)` | The `ThreadInfo` a committed batch produces. |
| `commitFingerprint(batch)` | SHA-256 of the canonical batch, to detect a reused `commitId`. |
| `validateSession(value, previous, expectedRevision, thread)` | The checks `sessions.compareAndSet` must make, including no U+0000 or lone surrogates (`InvalidData`). |
| `checkpointSafety(checkpoint)` | `{ forkable, unsafeReason }` for `CheckpointInfo`. |
| `prepareStoredRecord(options, createdAt?)` | Validates `AppendRecordOptions` (no U+0000 or lone surrogates, `InvalidData`) and builds the `StoredRecord` to save. |
| `pageRows(rows, options, binding)` | Sorts rows by `createdAt` (or `startedAt`) and `id`, and pages them with a cursor bound to `binding`. |
| `pageAfter(options, binding)`, `encodeCursor(value)`, `decodeCursor(cursor)` | Cursor parts used by `pageRows`. A malformed cursor throws `InvalidCursor`. |
| `limitOf(limit?)` | Checks a page limit: default 50, 1 to 200, otherwise `InvalidConfiguration`. |
| `recordBinding(kind, threadId, query)`, `historyCursor(id, options, query)` | Cursor bindings for execution records and history. |
| `compareOrdinal(a, b)` | Compares strings by UTF-8 bytes, the order every backend uses. |
| `canonicalJson(value)` | JSON with sorted keys, for equality checks and fingerprints. |
| `normalizeScope(scope?)`, `matchesScope(state, filter?)` | Validate a scope (scalar values only) and test whether a row matches a filter. |
| `assertStorableJson(value)` | Checks JSON data that every backend stores unchanged: no U+0000 and no lone surrogates (`InvalidData`). |
| `assertJson(value)`, `immutable(value)`, `deepFreeze(value)` | Check plain JSON data (`InvalidData` otherwise); clone and freeze it; freeze without cloning. |
| `parseData(schema, value, target, details?)`, `parseDataAsync(schema, value, target, details?)`, `parsePayload(schema, payload, details)`, `requireSchema(schema, name)` | Parse developer data with a zod schema (`parseDataAsync` also runs async refinements and transforms) and require JSON output, throwing `InvalidData` with `details: { target, issues, ...details }` (`target` from `DATA_TARGET`; issues name paths, never values); parse a suspend payload (without a schema only `undefined` or `null`, stored as `null`); throw `InvalidConfiguration` unless `schema` is a zod schema or `undefined`. |
| `randomIds`, `systemClock` | Default `IdGenerator` (`next(kind)`) and `Clock` (`now()` as an ISO string). |
| `requireId(id, name?, code?)`, `fail(code, message)` | Throw `InvalidConfiguration`, or the given `code`, for an empty ID; throw a `BeavoryError`. |

## Related

- [Storage guide](../integrations/storage.md)
- [Storage overview](../docs/storage.md)
- [Plugin](plugin.md)
- [Thread](thread.md)
- [Testing](testing.md)
- [Errors](errors.md)
