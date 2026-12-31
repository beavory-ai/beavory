import { BeavoryError, fail, requireId } from "../errors.js";
import {
  randomIds,
  systemClock,
  type IdGenerator,
  type Clock,
  type JsonObject,
} from "../helpers/json.js";
import {
  normalizeInstruction,
  type Instruction,
} from "../instructions/instruction.js";
import type { MessageData } from "../messages/message.js";
import { inputMessages } from "../messages/codec.js";
import type {
  Checkpoint,
  CheckpointCause,
  Scope,
  StateQuery,
  ThreadInfo,
  PluginStateSnapshot,
} from "./schema.js";
import type { CommitBatch, StorageBackend } from "./storage-ports.js";
import { CommitCoordinator, canonicalJson, historyChange } from "./commit.js";
import { normalizeScope } from "./scope.js";
import { StateQueries } from "./queries.js";

/** How long a thread lease lasts before another owner may take it over; executions renew theirs (engine/frame.ts). */
export const LEASE_TTL_MS = 30_000;
const REGISTRATION_CONFLICT = "RegistrationConflict";
const OWNER_ACTIVE = "OwnerActive";
// Errors a create gets when another create of the same id won the race.
const CREATE_RACE_CODES: readonly string[] = [OWNER_ACTIVE, "CommitConflict", "OwnershipLost"];
export interface CreateThreadOptions {
  id?: string;
  title?: string;
  scope?: Scope;
  instructions?: string | Instruction;
  messages?: readonly MessageData[];
  metadata?: JsonObject;
}
export class ThreadService {
  constructor(
    private readonly backend: StorageBackend,
    private readonly ids: IdGenerator = randomIds,
    private readonly clock: Clock = systemClock,
  ) { }
  async create(
    options: CreateThreadOptions = {},
    internal?: {
      agentId?: string;
      pluginStates?: readonly PluginStateSnapshot[];
      lineage?: { parentThreadId: string; sourceCheckpointId: string };
    },
  ): Promise<ThreadInfo> {
    const id = requireId(options.id ?? this.ids.next("thread"), "thread id");
    if (await this.backend.threads.get(id, { includeDeleted: true }))
      fail(REGISTRATION_CONFLICT, "Thread ID already exists: " + id);
    const conflict = async (error: unknown, leasing = false): Promise<never> => {
      if (
        BeavoryError.isInstance(error) &&
        CREATE_RACE_CODES.includes(error.code) &&
        // The pre-check showed the id is no Thread, so the lease holder is another create of it.
        ((leasing && error.code === OWNER_ACTIVE) ||
          (await this.backend.threads.get(id, { includeDeleted: true })))
      )
        throw new BeavoryError(
          REGISTRATION_CONFLICT,
          (leasing ? "Thread ID is taken or being created: " : "Thread ID already exists: ") + id,
          { cause: error },
        );
      throw error;
    };
    const lease = await this.backend.ownership
      .acquire({
        threadId: id,
        ownerToken: this.ids.next("owner"),
        ttlMs: LEASE_TTL_MS,
      })
      .catch((error: unknown) => conflict(error, true));
    try {
      const cause: CheckpointCause = internal?.lineage ? "ForkCreated" : "ThreadCreated";
      const cp: CommitBatch["checkpoint"] = {
        id: this.ids.next("checkpoint"),
        threadId: id,
        parentCheckpointId: null,
        revision: 1,
        schemaVersion: 1,
        createdAt: this.clock.now(),
        cause,
        execution: null,
        state: {
          scope: normalizeScope(options.scope),
          metadata: {
            ...options.metadata,
            ...(options.title !== undefined ? { title: options.title } : {}),
          },
          instructions:
            options.instructions !== undefined
              ? normalizeInstruction(options.instructions)
              : null,
          pluginStates: (internal?.pluginStates ?? []).map((state) => ({
            ...state,
            ownerId: id,
          })),
        },
      };
      await new CommitCoordinator(this.backend).commit(
        {
          commitId: this.ids.next("commit"),
          threadId: id,
          expectedRevision: 0,
          checkpoint: cp,
          messages: historyChange([], inputMessages(options.messages ?? []), cause),
          records: [],
          ...(internal?.lineage ? { lineage: internal.lineage } : {}),
          ...(internal?.agentId !== undefined ? { agentId: internal.agentId } : {}),
        },
        lease,
      ).catch((error: unknown) => conflict(error));
      return (await this.backend.threads.get(id))!;
    } finally {
      await this.backend.ownership.release(lease);
    }
  }
  async mutate(
    id: string,
    transform: (cp: Checkpoint) => Checkpoint,
    query: StateQuery = {},
    deleteThread = false,
  ): Promise<void> {
    const queries = new StateQueries(this.backend);
    await queries.requireIdleThread(id, query);
    const lease = await this.backend.ownership.acquire({
      threadId: id,
      ownerToken: this.ids.next("owner"),
      ttlMs: LEASE_TTL_MS,
    });
    try {
      const head = await queries.requireIdleThread(id, query);
      const cp = (await this.backend.checkpoints.get(
        head.currentCheckpointId,
      ))!;
      const transformed = transform(cp);
      if (
        canonicalJson(transformed.state.scope) !==
        canonicalJson(cp.state.scope)
      )
        fail("ThreadScopeMismatch", "Scope cannot be changed");
      const { messages, ...state } = transformed.state;
      const next = {
        ...transformed,
        state,
        id: this.ids.next("checkpoint"),
        threadId: id,
        parentCheckpointId: cp.id,
        revision: cp.revision + 1,
        createdAt: this.clock.now(),
      };
      await new CommitCoordinator(this.backend).commit(
        {
          commitId: this.ids.next("commit"),
          threadId: id,
          expectedRevision: cp.revision,
          checkpoint: next,
          messages: historyChange(cp.state.messages, messages, next.cause),
          records: [],
          ...(deleteThread ? { deleteThread: true } : {}),
        },
        lease,
      );
    } finally {
      await this.backend.ownership.release(lease);
    }
  }
  async rename(
    id: string,
    title: string,
    query: StateQuery = {},
  ): Promise<void> {
    if (typeof title !== "string")
      fail("InvalidConfiguration", "Title must be text");
    return this.mutate(
      id,
      (cp) => ({
        ...cp,
        state: { ...cp.state, metadata: { ...cp.state.metadata, title } },
      }),
      query,
    );
  }
  purge(id: string, query: StateQuery = {}): Promise<void> {
    return this.backend.threads.purge(id, query);
  }
  async delete(id: string, query: StateQuery = {}): Promise<void> {
    return this.mutate(id, (cp) => cp, query, true);
  }
}
