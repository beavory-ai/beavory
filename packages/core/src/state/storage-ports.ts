import type { MessageData } from "../messages/message.js";
import type {
  Checkpoint,
  Page,
  PageOptions,
  CheckpointInfo,
  HistoryOptions,
  HistoryDataPage,
  RecordQuery,
  SessionRecord,
  ThreadInfo,
  RecordEntry,
  RecordKind,
  RecordTypes,
  StateQuery,
  StreamsQuery,
  ListedStream,
  PluginStateSnapshot,
  ThreadState,
} from "./schema.js";
import type { RecordStore } from "./records.js";
export interface Lease {
  threadId: string;
  ownerToken: string;
  fencingToken: number;
  expiresAt: string;
}
export interface CommitBatch {
  commitId: string;
  threadId: string;
  expectedRevision: number;
  checkpoint: Omit<Checkpoint, "state"> & { state: Omit<ThreadState, "messages"> };
  /**
   * The new history: the first `keep` messages of the parent checkpoint, then `append`. A new Thread and a fork keep 0.
   * `openToolCalls` says whether that whole history leaves a tool call without a result: such a checkpoint is not forkable.
   */
  messages: { keep: number; append: readonly MessageData[]; openToolCalls: boolean };
  records: readonly RecordEntry[];
  lineage?: { parentThreadId: string; sourceCheckpointId: string };
  /** Sent with the commit that creates a Thread; the Thread keeps it. */
  agentId?: string;
  deleteThread?: boolean;
}
export interface CommitReceipt {
  commitId: string;
  threadId: string;
  revision: number;
  checkpointId: string;
}
export interface ThreadStore {
  purge(id: string, query?: StateQuery): Promise<void>;
  get(
    id: string,
    options?: { includeDeleted?: boolean },
  ): Promise<ThreadInfo | null>;
  /** With `agentId`, only the Threads of that Agent. */
  page(query: StateQuery & PageOptions & { agentId?: string }): Promise<Page<ThreadInfo>>;
  list(query?: StateQuery): Promise<readonly ThreadInfo[]>;
}
export interface ExecutionStore {
  /** Across Threads that are not deleted, newest `startedAt` first and then by descending id. */
  listStreams(query: StreamsQuery): Promise<Page<ListedStream>>;
  page<K extends RecordKind>(
    kind: K,
    threadId: string,
    query: RecordQuery,
  ): Promise<Page<RecordTypes[K]>>;
  get<K extends RecordKind>(
    kind: K,
    id: string,
    options?: { threadId?: string; atCheckpointId?: string },
  ): Promise<RecordTypes[K] | null>;
  listRecords<K extends RecordKind>(
    kind: K,
    threadId: string,
    options?: { atCheckpointId?: string },
  ): Promise<readonly RecordTypes[K][]>;
}
export interface CheckpointStore {
  page(threadId: string, options: PageOptions): Promise<Page<CheckpointInfo>>;
  history(
    threadId: string,
    options: HistoryOptions,
    query?: StateQuery,
  ): Promise<HistoryDataPage>;
  /** With `messages: false` the checkpoint comes with an empty `state.messages`, without reading them. */
  get(id: string, options?: { messages?: boolean }): Promise<Checkpoint | null>;
  list(threadId: string): Promise<readonly Checkpoint[]>;
}
export interface CommitPort {
  /**
   * Checks the lease, the expected revision and the parent checkpoint, and writes the whole batch, in one atomic step. The
   * same `commitId` and content again returns the first receipt, whatever the lease and the revision are by then; other
   * content is `CommitConflict`. A refused commit writes nothing. `CommitConflict` must mean "this batch was not stored",
   * because the caller does not look the commit up after it: a unique violation on the receipt, from the same commit
   * running twice at once, has to compare the stored receipt first.
   */
  commit(batch: CommitBatch, lease: Lease): Promise<CommitReceipt>;
  lookupCommit(id: string): Promise<CommitReceipt | null>;
}
export interface OwnershipPort {
  acquire(request: {
    threadId: string;
    ownerToken: string;
    ttlMs: number;
  }): Promise<Lease>;
  renew(lease: Lease, ttlMs: number): Promise<Lease>;
  release(lease: Lease): Promise<void>;
}
export interface StorageBackend {
  readonly records: RecordStore;
  readonly sessions: {
    get(id: string, query?: StateQuery): Promise<SessionRecord | null>;
    page(
      query: StateQuery & PageOptions & { agentId: string },
    ): Promise<Page<SessionRecord>>;
    /** Validate revision and selected Thread existence/scope atomically before writing. */
    compareAndSet(
      value: SessionRecord,
      expectedRevision: number,
    ): Promise<void>;
  };
  readonly ownedState: {
    get(
      key: Pick<
        PluginStateSnapshot,
        "ownerType" | "ownerId" | "pluginId" | "namespace"
      >,
    ): Promise<PluginStateSnapshot | null>;
    compareAndSet(
      state: PluginStateSnapshot,
      expectedRevision: number,
    ): Promise<void>;
  };
  readonly id: string;
  readonly capabilities: {
    durable: boolean;
    atomicCommit: true;
    coordination: "single-process" | "multi-process";
  };
  readonly threads: ThreadStore;
  readonly executions: ExecutionStore;
  readonly checkpoints: CheckpointStore;
  readonly commits: CommitPort;
  readonly ownership: OwnershipPort;
  close(): Promise<void>;
}
