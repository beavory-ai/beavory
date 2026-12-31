import { openDatabase, type MongoDBStorageOptions } from "./database.js";
import {
  touchThread,
  assertOwnership,
  createOwnership,
} from "./ownership.js";
import {
  interval,
  readVersions,
  hydrateCheckpoint,
  writeCheckpoint,
  writeRecords,
  MESSAGES,
} from "./versions.js";
import type { ClientSession } from "mongodb";
import { initializeSchema } from "./schema.js";
import { isDuplicateKey, KEY_EXISTS, storageTransaction, transaction } from "./transaction.js";
import {
  buildThreadInfo,
  canonicalJson,
  commitFingerprint,
  encodeCursor,
  fail,
  historyCursor,
  immutable,
  limitOf,
  matchesScope,
  recordBinding,
  streamsBinding,
  pageAfter,
  validateBatch,
  validateSession,
  type Checkpoint,
  type CommitReceipt,
  type MessageData,
  type PluginStateSnapshot,
  type RecordKind,
  type RecordTypes,
  type StreamRecord,
  type SessionRecord,
  type StorageBackend,
  type ThreadInfo,
} from "@beavory/core";
import { decode, mongoPage, pageOf, scopeFilter, scopeTokens, type Row } from "./queries.js";
import { createRecordStore } from "./records.js";
import { DISPOSED, guardClosed } from "./closed.js";

const ERROR_CODE = {
  INVALID_CONFIGURATION: "InvalidConfiguration",
  COMMIT_CONFLICT: "CommitConflict",
  THREAD_NOT_FOUND: "ThreadNotFound",
} as const;
const BACKEND_CLOSED = "Backend closed";
const UNRESOLVED_TOOL_CALLS = "UnresolvedToolCalls";

const kinds = [
  "streams",
  "turns",
  "model_attempts",
  "tool_executions",
  "interrupts",
] as const;
const key = (...parts: (string | number)[]) => canonicalJson(parts);
const validKind = (kind: RecordKind) => {
  if (!kinds.includes(kind))
    fail(ERROR_CODE.INVALID_CONFIGURATION, "Unknown record kind");
};

export async function createMongoDBBackend(
  options: MongoDBStorageOptions,
): Promise<StorageBackend> {
  const db = openDatabase(options);
  const collections = await initializeSchema(db);
  const {
    threads,
    checkpoints,
    versions,
    sessions,
    owned,
    leases,
    commits,
  } = collections;
  const head = async (id: string, session?: ClientSession) =>
    decode<ThreadInfo>(await threads.findOne({ _id: id }, { session }));
  const cpRow = (id: string, session?: ClientSession) =>
    checkpoints.findOne({ _id: id }, { session });
  /** The receipt of a stored commit; one under the same id with another payload is a conflict. */
  const receipt = async (id: string, fingerprint: string, session?: ClientSession) => {
    const stored = await commits.findOne({ _id: id }, session ? { session } : { readPreference: "primary" });
    if (stored && stored.fingerprint !== fingerprint)
      fail(ERROR_CODE.COMMIT_CONFLICT, "commitId reused with different payload");
    return decode<CommitReceipt>(stored);
  };
  async function recordCheckpoint(
    threadId: string,
    atCheckpointId: string | undefined,
    session: ClientSession,
  ) {
    const row = await cpRow(
      atCheckpointId ??
      (await head(threadId, session))?.currentCheckpointId ??
      "",
      session,
    );
    return row?.threadId === threadId ? row : null;
  }
  const ownerKey = (
    value: Pick<
      PluginStateSnapshot,
      "ownerType" | "ownerId" | "pluginId" | "namespace"
    >,
  ) => key(value.ownerType, value.ownerId, value.pluginId, value.namespace);
  let closed = false;
  return guardClosed<StorageBackend>({
    records: createRecordStore(collections.records),
    id: "mongodb",
    capabilities: {
      durable: true,
      atomicCommit: true,
      coordination: "multi-process",
    },
    sessions: {
      get: async (id, query = {}) =>
        decode<SessionRecord>(
          await sessions.findOne({ _id: id, ...scopeFilter(query.scope) }),
        ),
      page: (query) =>
        mongoPage<SessionRecord>(
          sessions,
          { agentId: query.agentId, ...scopeFilter(query.scope) },
          query,
          canonicalJson({ agentId: query.agentId, scope: query.scope ?? {} }),
        ),
      compareAndSet: async (value, expected) => {
        value = immutable(value);
        // Every stored Thread already has a lease document; a missing one fails ThreadNotFound below.
        await storageTransaction(db, async (session) => {
          if (value.selectedThreadId)
            await touchThread(leases, value.selectedThreadId, session);
          const old = decode<SessionRecord>(
            await sessions.findOne({ _id: value.id }, { session }),
          );
          validateSession(
            value,
            old,
            expected,
            value.selectedThreadId
              ? await head(value.selectedThreadId, session)
              : null,
          );
          await sessions.replaceOne(
            { _id: value.id },
            {
              _id: value.id,
              id: value.id,
              agentId: value.agentId,
              selectedThreadId: value.selectedThreadId,
              scopeTokens: scopeTokens(value.scope),
              sortDate: value.createdAt,
              body: canonicalJson(value),
            },
            { upsert: true, session },
          );
        });
      },
    },
    ownedState: {
      get: async (value) =>
        decode<PluginStateSnapshot>(
          await owned.findOne({ _id: ownerKey(value) }),
        ),
      compareAndSet: (value, expected) => {
        value = immutable(value);
        return storageTransaction(db, async (session) => {
          if (!["agent", "session"].includes(value.ownerType))
            fail(
              ERROR_CODE.INVALID_CONFIGURATION,
              "Execution state must use checkpoints",
            );
          const id = ownerKey(value),
            old = decode<PluginStateSnapshot>(
              await owned.findOne({ _id: id }, { session }),
            );
          if (
            (old?.revision ?? 0) !== expected ||
            value.revision !== expected + 1
          )
            fail(ERROR_CODE.COMMIT_CONFLICT, "Owned state revision changed");
          await owned.replaceOne(
            { _id: id },
            { _id: id, body: canonicalJson(value) },
            { session, upsert: true },
          );
        });
      },
    },
    ownership: createOwnership(leases),
    threads: {
      get: async (id, options) => {
        const value = await head(id);
        return value && (!value.deleted || options?.includeDeleted)
          ? value
          : null;
      },
      list: async (query = {}) =>
        (
          await threads
            .find({ deleted: false, ...scopeFilter(query.scope) })
            .sort({ sortDate: 1, id: 1 })
            .toArray()
        ).map((row) => decode<ThreadInfo>(row)!),
      page: (query) =>
        mongoPage<ThreadInfo>(
          threads,
          { ...(query.agentId === undefined ? {} : { agentId: query.agentId }), deleted: false, ...scopeFilter(query.scope) },
          query,
          canonicalJson({ agentId: query.agentId ?? null, scope: query.scope ?? {} }),
        ),
      purge: async (id, query = {}) => {
        // Every stored Thread already has a lease document; a missing one fails ThreadNotFound below.
        await storageTransaction(db, async (session) => {
          const free = await leases.updateOne(
            { _id: id, $expr: { $lte: ["$expiresAt", "$$NOW"] } },
            { $inc: { serial: 1 } },
            { session },
          );
          const info = await head(id, session);
          if (!info || !matchesScope(info.scope, query.scope))
            fail(ERROR_CODE.THREAD_NOT_FOUND, "Thread does not match query");
          if (!info.deleted)
            fail("ThreadNotDeleted", "Soft-delete the thread before purging");
          if (!free.matchedCount || info.activeStreamId)
            fail("ThreadBusy", "Thread has active execution or ownership");
          // A retained fork can also identify its source checkpoint explicitly.
          const sources = (
            await checkpoints
              .find({ threadId: id }, { session, projection: { _id: 1 } })
              .toArray()
          ).map((cp) => cp._id);
          if (
            await threads.findOne(
              {
                $or: [
                  { parentThreadId: id },
                  { sourceCheckpointId: { $in: sources } },
                ],
              },
              { session },
            )
          )
            fail("ThreadReferenced", "Retained fork references this thread");
          for (const collection of [
            versions,
            checkpoints,
            commits,
          ])
            await collection.deleteMany({ threadId: id }, { session });
          await threads.deleteOne({ _id: id }, { session });
        });
      },
    },
    checkpoints: {
      get: (id, options) =>
        storageTransaction(db, async (session) => {
          const row = await cpRow(id, session);
          return row ? hydrateCheckpoint(versions, row, session, options?.messages) : null;
        }),
      list: (threadId) =>
        storageTransaction(db, async (session) => {
          const rows = await checkpoints
            .find({ threadId }, { session })
            .sort({ revision: 1 })
            .toArray(),
            result: Checkpoint[] = [];
          for (const row of rows)
            result.push(await hydrateCheckpoint(versions, row, session));
          return result;
        }),
      page: (threadId, options) =>
        mongoPage(
          checkpoints,
          { threadId },
          options,
          "checkpoints:" + threadId,
          undefined,
          (row) => ({
            id: row._id,
            threadId,
            revision: row.revision,
            createdAt: row.sortDate,
            cause: row.cause,
            forkable: !row.openToolCalls,
            unsafeReason: row.openToolCalls ? UNRESOLVED_TOOL_CALLS : null,
          }),
        ),
      history: (threadId, options, query = {}) =>
        storageTransaction(db, async (session) => {
          const info = await head(threadId, session);
          if (!info || info.deleted || !matchesScope(info.scope, query.scope))
            fail(ERROR_CODE.THREAD_NOT_FOUND, "Thread does not match query");
          const { binding, cursor } = historyCursor(threadId, options, query),
            limit = limitOf(options.limit);
          const cp = await recordCheckpoint(
            threadId,
            cursor?.checkpointId ??
            options.atCheckpointId ??
            info.currentCheckpointId,
            session,
          );
          if (!cp) fail("CheckpointNotFound", "No checkpoint for history");
          const end = cursor?.end ?? cp.messageCount;
          if (end > cp.messageCount)
            fail("InvalidCursor", "Invalid history position");
          const begin = Math.max(0, end - limit);
          const items = (
            await versions
              .find(
                {
                  ...interval(threadId, MESSAGES, cp.revision),
                  position: { $gte: begin, $lt: end },
                },
                { session },
              )
              .sort({ position: 1 })
              .limit(limit)
              .toArray()
          ).map((row) => decode<MessageData>(row)!);
          return {
            items,
            checkpointId: cp._id,
            revision: cp.revision,
            nextCursor: begin
              ? encodeCursor({
                v: 1,
                binding,
                checkpointId: cp._id,
                end: begin,
              })
              : null,
          };
        }),
    },
    executions: {
      listStreams: async (query) => {
        const binding = streamsBinding(query), after = pageAfter(query, binding), limit = limitOf(query.limit), tokens = scopeTokens(query.scope);
        const joined = (from: string, as: string) => ({ $lookup: { from, localField: "threadId", foreignField: "_id", as } });
        const rows = await versions.aggregate<Row & { lease: Row[]; now: Date }>([
          {
            $match: {
              agentId: query.agentId, toRevision: null,
              ...(query.status === undefined ? {} : { status: query.status }),
              ...(after ? { $or: [{ sortDate: { $lt: after[0] } }, { sortDate: after[0], id: { $lt: after[1] } }] } : {}),
            },
          },
          { $sort: { sortDate: -1, id: -1 } },
          // The Thread has the execution's scope, as tokens a query can match.
          joined(threads.collectionName, "thread"),
          { $match: { "thread.deleted": false, ...(tokens.length ? { "thread.scopeTokens": { $all: tokens } } : {}) } },
          { $limit: limit + 1 },
          joined(leases.collectionName, "lease"),
          { $set: { now: "$$NOW" } },
        ]).toArray();
        return pageOf(rows, limit, binding, (row) =>
          immutable({ ...decode<StreamRecord>(row)!, owned: row.lease.some(({ expiresAt }: Row) => expiresAt > row.now) }));
      },
      page: (kind, threadId, query) =>
        storageTransaction(db, async (session) => {
          validKind(kind);
          const cp = await recordCheckpoint(
            threadId,
            query.atCheckpointId,
            session,
          );
          if (!cp) fail("CheckpointNotFound", "No checkpoint for records");
          const filter = interval(threadId, kind, cp.revision);
          for (const field of ["streamId", "turnId", "status"] as const)
            if (query[field] !== undefined) filter[field] = query[field];
          return mongoPage<any>(
            versions,
            filter,
            query,
            recordBinding(kind, threadId, query),
            session,
          );
        }),
      listRecords: <K extends RecordKind>(
        kind: K,
        threadId: string,
        query?: { atCheckpointId?: string },
      ) =>
        storageTransaction(db, async (session) => {
          validKind(kind);
          const cp = await recordCheckpoint(
            threadId,
            query?.atCheckpointId,
            session,
          );
          return cp
            ? readVersions<RecordTypes[K]>(
              versions,
              kind,
              threadId,
              cp.revision,
              session,
            )
            : [];
        }),
      get: <K extends RecordKind>(
        kind: K,
        id: string,
        query?: { threadId?: string; atCheckpointId?: string },
      ) =>
        storageTransaction(db, async (session) => {
          validKind(kind);
          if (query?.threadId || query?.atCheckpointId) {
            const cp = query.threadId
              ? await recordCheckpoint(
                query.threadId,
                query.atCheckpointId,
                session,
              )
              : await cpRow(query.atCheckpointId!, session);
            return cp
              ? decode<RecordTypes[K]>(
                await versions.findOne(
                  { ...interval(cp.threadId, kind, cp.revision), id },
                  { session },
                ),
              )
              : null;
          }
          for await (const row of versions.find(
            { kind, id, toRevision: null },
            { session },
          )) {
            const info = await head(row.threadId, session);
            if (info && !info.deleted) return decode<RecordTypes[K]>(row);
          }
          return null;
        }),
    },
    commits: {
      lookupCommit: async (id) =>
        // A secondary may not have a commit yet whose answer was lost.
        decode<CommitReceipt>(await commits.findOne({ _id: id }, { readPreference: "primary" })),
      commit: async (batch, lease) => {
        batch = immutable(batch);
        lease = immutable(lease);
        validateBatch(batch);
        const fingerprint = await commitFingerprint(batch);
        if (closed) fail(DISPOSED, BACKEND_CLOSED);
        const cp = batch.checkpoint;
        try {
          return await transaction(db, async (session) => {
            // First: a repeated commit, or a transaction run again, finds its receipt before anything can conflict.
            const prior = await receipt(batch.commitId, fingerprint, session);
            if (prior) return prior;
            if (lease.threadId !== batch.threadId)
              fail("OwnershipLost", "Lease belongs to another thread");
            await assertOwnership(leases, lease, session);
            const old = await head(batch.threadId, session);
            if (
              (old?.revision ?? 0) !== batch.expectedRevision ||
              old?.deleted ||
              cp.parentCheckpointId !== (old?.currentCheckpointId ?? null)
            )
              fail(ERROR_CODE.COMMIT_CONFLICT, "Head changed");
            if (await cpRow(cp.id, session))
              fail(ERROR_CODE.COMMIT_CONFLICT, "Checkpoint ID already exists");
            if (batch.lineage) {
              // A purge of the parent meanwhile must conflict with this commit.
              await touchThread(leases, batch.lineage.parentThreadId, session);
              const parent = await head(batch.lineage.parentThreadId, session),
                source = await cpRow(batch.lineage.sourceCheckpointId, session);
              if (!parent || parent.deleted || source?.threadId !== parent.id)
                fail(ERROR_CODE.THREAD_NOT_FOUND, "Fork source is no longer available");
            }
            for (const entry of batch.records) validKind(entry.kind);
            // Look up only the records the checkpoint references, not every current record.
            const referenced = async <K extends RecordKind>(
              kind: K,
              id: string,
            ): Promise<RecordTypes[K] | null> => {
              const entry = batch.records.find(
                (record) => record.kind === kind && record.id === id,
              );
              return entry
                ? (entry.data as RecordTypes[K])
                : decode<RecordTypes[K]>(
                  await versions.findOne(
                    { threadId: batch.threadId, kind, id, toRevision: null },
                    { session },
                  ),
                );
            };
            const stream = cp.execution
              ? await referenced("streams", cp.execution.streamId)
              : null;
            if (cp.execution && !stream)
              fail(ERROR_CODE.COMMIT_CONFLICT, "Missing stream reference");
            if (
              cp.execution?.pendingInterruptId &&
              !(await referenced("interrupts", cp.execution.pendingInterruptId))
            )
              fail(ERROR_CODE.COMMIT_CONFLICT, "Missing interrupt reference");
            await writeCheckpoint(checkpoints, versions, batch, session);
            await writeRecords(versions, batch, session);
            const info = buildThreadInfo(batch, old, stream);
            await threads.replaceOne(
              { _id: info.id },
              {
                _id: info.id,
                id: info.id,
                agentId: info.agentId,
                deleted: info.deleted,
                scopeTokens: scopeTokens(info.scope),
                sortDate: info.createdAt,
                parentThreadId: info.parentThreadId,
                sourceCheckpointId: info.sourceCheckpointId,
                body: canonicalJson(info),
              },
              { session, upsert: true },
            );
            if (info.deleted)
              for await (const row of sessions.find(
                { selectedThreadId: info.id },
                { session },
              )) {
                const value = decode<SessionRecord>(row)!;
                const next = {
                  ...value,
                  selectedThreadId: null,
                  revision: value.revision + 1,
                  updatedAt: cp.createdAt,
                };
                await sessions.updateOne(
                  { _id: row._id },
                  { $set: { selectedThreadId: null, body: canonicalJson(next) } },
                  { session },
                );
              }
            const stored: CommitReceipt = {
              commitId: batch.commitId,
              threadId: batch.threadId,
              revision: cp.revision,
              checkpointId: cp.id,
            };
            await commits.insertOne(
              {
                _id: batch.commitId,
                threadId: batch.threadId,
                fingerprint,
                body: canonicalJson(stored),
              },
              { session },
            );
            // Writing takes time: a lease that expired meanwhile rolls everything back.
            await assertOwnership(leases, lease, session);
            return stored;
          });
        } catch (error) {
          if (!isDuplicateKey(error)) throw error;
          // Another writer stored the key first. It can have stored this very commit, which is then no conflict.
          return await receipt(batch.commitId, fingerprint) ??
            fail(ERROR_CODE.COMMIT_CONFLICT, KEY_EXISTS);
        }
      },
    },
    close: async () => {
      closed = true;
    },
  }, () => closed, BACKEND_CLOSED);
}
