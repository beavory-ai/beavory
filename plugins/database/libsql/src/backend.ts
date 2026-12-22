import { openDatabase, type LibsqlStorageOptions } from "./database.js";
import {
  canonicalJson,
  buildThreadInfo,
  recordBinding,
  validateSession,
  type SessionRecord,
  commitFingerprint,
  validateBatch,
  fail,
  immutable,
  matchesScope,
  type CommitBatch,
  type CommitReceipt,
  type StorageBackend,
  type ThreadInfo,
  type RecordKind,
  type RecordTypes,
  type PluginStateSnapshot,
} from "@tessar/core";
import { initializeSchema, recordTables } from "./schema.js";
import { createRecordStore } from "./records.js";
import { transaction } from "./transaction.js";
import {
  sqlPage,
  scopePredicate,
  historyPage,
  checkpointPage,
} from "./queries.js";
import {
  readVersions,
  writeVersions,
  writeCheckpoint,
  hydrateCheckpoint,
} from "./versions.js";
import {
  databaseNow,
  assertOwnership,
  createOwnership,
} from "./ownership.js";
import { guardClosed } from "./closed.js";

const ERROR_CODE = {
  INVALID_CONFIGURATION: "InvalidConfiguration",
  COMMIT_CONFLICT: "CommitConflict",
} as const;
const BACKEND_CLOSED = "Backend closed";
export type { LibsqlStorageOptions } from "./database.js";
export async function createLibsqlBackend(
  options: LibsqlStorageOptions,
): Promise<StorageBackend> {
  const db = openDatabase(options);
  await initializeSchema(db);
  const getJson = <T>(
    sql: string,
    ...values: (string | number)[]
  ): T | null => {
    const row = db.prepare(sql).get(...values) as { body: string } | undefined;
    return row ? (immutable(JSON.parse(row.body)) as T) : null;
  };
  const head = (id: string) =>
    getJson<ThreadInfo>(`SELECT body FROM ${db.prefix}tessar_threads WHERE id=?`, id);
  const checkpointRow = (id: string) =>
    db
      .prepare(
        `SELECT thread_id,revision,body FROM ${db.prefix}tessar_checkpoints WHERE id=?`,
      )
      .get(id) as
    | { thread_id: string; revision: number; body: string }
    | undefined;
  const checkKind = (kind: RecordKind) => {
    if (!recordTables.includes(kind))
      fail(ERROR_CODE.INVALID_CONFIGURATION, "Unknown record kind");
  };
  const records = (kind: RecordKind, threadId: string, cp?: string, id?: string) => {
    checkKind(kind);
    const row = checkpointRow(cp ?? head(threadId)?.currentCheckpointId ?? "");
    return row && row.thread_id === threadId
      ? readVersions<any>(db, kind, threadId, row.revision, id)
      : [];
  };
  const ownerKey = (
    key: Pick<
      PluginStateSnapshot,
      "ownerType" | "ownerId" | "pluginId" | "namespace"
    >,
  ) => canonicalJson([key.ownerType, key.ownerId, key.pluginId, key.namespace]);
  let closed = false;
  return guardClosed<StorageBackend>({
    records: createRecordStore(db),
    sessions: {
      get: async (id, query = {}) => {
        const row = getJson<SessionRecord>(
          `SELECT body FROM ${db.prefix}tessar_sessions WHERE id=?`,
          id,
        );
        return row && matchesScope(row.scope, query.scope) ? row : null;
      },
      page: async (query) => {
        const scope = scopePredicate(query.scope);
        return sqlPage<SessionRecord>(
          db,
          "sessions",
          "agent_id=? AND " + scope.sql,
          [query.agentId, ...scope.values],
          query,
          canonicalJson({ agentId: query.agentId, scope: query.scope ?? {} }),
          "created_at",
        );
      },
      compareAndSet: async (value, expected) =>
        transaction(db, () => {
          const old = getJson<SessionRecord>(
            `SELECT body FROM ${db.prefix}tessar_sessions WHERE id=?`,
            value.id,
          );
          validateSession(
            value,
            old,
            expected,
            value.selectedThreadId ? head(value.selectedThreadId) : null,
          );
          db.prepare(
            `INSERT INTO ${db.prefix}tessar_sessions VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET selected_thread_id=excluded.selected_thread_id,revision=excluded.revision,updated_at=excluded.updated_at,body=excluded.body`,
          ).run(
            value.id,
            value.agentId,
            value.selectedThreadId,
            value.revision,
            value.createdAt,
            value.updatedAt,
            canonicalJson(value),
          );
        }),
    },
    id: "libsql",
    capabilities: {
      durable: true,
      atomicPublish: true,
      coordination: "multi-process",
    },
    threads: {
      purge: async (id, query = {}) =>
        transaction(db, () => {
          const info = head(id);
          if (!info || !matchesScope(info.scope, query.scope))
            fail("ThreadNotFound", "Thread does not match query");
          if (!info.deleted)
            fail("ThreadNotDeleted", "Soft-delete the thread before purging");
          if (
            info.activeStreamId ||
            db
              .prepare(
                `SELECT 1 FROM ${db.prefix}tessar_leases WHERE thread_id=? AND expires_at>?`,
              )
              .get(id, databaseNow(db))
          )
            fail("ThreadBusy", "Thread has active execution or ownership");
          // `+id` drops TEXT affinity so SQLite can use the json_extract expression index.
          if (
            db
              .prepare(
                `SELECT 1 FROM ${db.prefix}tessar_threads WHERE json_extract(body,'$.parentThreadId')=? OR json_extract(body,'$.sourceCheckpointId') IN (SELECT +id FROM ${db.prefix}tessar_checkpoints WHERE thread_id=?) LIMIT 1`,
              )
              .get(id, id)
          )
            fail("ThreadReferenced", "Retained fork references this thread");
          for (const table of [
            ...recordTables,
            "messages",
            "checkpoints",
            "commits",
          ])
            db.prepare(
              `DELETE FROM ${db.prefix}tessar_` + table + " WHERE thread_id=?",
            ).run(id);
          db.prepare(
            `DELETE FROM ${db.prefix}tessar_staging WHERE json_extract(body,'$.threadId')=?`,
          ).run(id);
          db.prepare(`DELETE FROM ${db.prefix}tessar_threads WHERE id=?`).run(id);
        }),
      page: async (query) => {
        const scope = scopePredicate(query.scope);
        return sqlPage<ThreadInfo>(
          db,
          "threads",
          "deleted=0 AND " + scope.sql,
          scope.values,
          query,
          canonicalJson(query.scope ?? {}),
          "created_at",
        );
      },
      get: async (id, options) => {
        const value = head(id);
        return value && (!value.deleted || options?.includeDeleted)
          ? value
          : null;
      },
      list: async (query) =>
        (
          db.prepare(`SELECT body FROM ${db.prefix}tessar_threads WHERE deleted=0 ORDER BY created_at,id`).all() as {
            body: string;
          }[]
        )
          .map((r) => immutable(JSON.parse(r.body)) as ThreadInfo)
          .filter((r) => matchesScope(r.scope, query?.scope)),
    },
    checkpoints: {
      page: async (threadId, options) => checkpointPage(db, threadId, options),
      history: async (threadId, options, query) =>
        transaction(db, () => historyPage(db, threadId, options, query), "read"),
      get: async (id) =>
        transaction(db, () => {
          const row = checkpointRow(id);
          return row ? hydrateCheckpoint(db, row.body) : null;
        }, "read"),
      list: async (threadId) =>
        transaction(db, () => (
          db
            .prepare(
              `SELECT body FROM ${db.prefix}tessar_checkpoints WHERE thread_id=? ORDER BY revision`,
            )
            .all(threadId) as { body: string }[]
        ).map((r) => hydrateCheckpoint(db, r.body)), "read"),
    },
    executions: {
      page: async (kind, threadId, query) => transaction(db, () => {
        checkKind(kind);
        const cp = checkpointRow(
          query.atCheckpointId ?? head(threadId)?.currentCheckpointId ?? "",
        );
        if (!cp || cp.thread_id !== threadId)
          fail("CheckpointNotFound", "No checkpoint for records");
        const values: (string | number)[] = [
          threadId,
          cp.revision,
          cp.revision,
        ];
        let where =
          "thread_id=? AND from_revision<=? AND (to_revision IS NULL OR ?<to_revision)";
        for (const [field, column] of [
          ["streamId", "stream_id"],
          ["turnId", "turn_id"],
          ["status", "status"],
        ] as const)
          if (query[field] !== undefined) {
            where += " AND " + column + "=?";
            values.push(query[field]!);
          }
        return sqlPage<any>(
          db,
          kind,
          where,
          values,
          query,
          recordBinding(kind, threadId, query),
          "sort_date",
        );
      }, "read"),
      get: async <K extends RecordKind>(
        kind: K,
        id: string,
        query?: { threadId?: string; atCheckpointId?: string },
      ) => transaction(db, () => {
        checkKind(kind);
        if (query?.threadId)
          return (records(kind, query.threadId, query.atCheckpointId, id)[0] ??
            null) as RecordTypes[K] | null;
        if (query?.atCheckpointId) {
          const row = checkpointRow(query.atCheckpointId);
          return (
            row
              ? (records(kind, row.thread_id, query.atCheckpointId, id)[0] ?? null)
              : null
          ) as RecordTypes[K] | null;
        }
        // CROSS JOIN keeps SQLite on the record ID index instead of looping over every live Thread.
        return getJson<RecordTypes[K]>(
          `SELECT r.body FROM ${db.prefix}tessar_` +
          kind +
          ` r CROSS JOIN ${db.prefix}tessar_threads t ON r.thread_id=t.id WHERE r.id=? AND r.to_revision IS NULL AND t.deleted=0`,
          id,
        );
      }, "read"),
      listRecords: async <K extends RecordKind>(
        kind: K,
        threadId: string,
        query?: { atCheckpointId?: string },
      ) => transaction(db, () => records(kind, threadId, query?.atCheckpointId) as RecordTypes[K][], "read"),
    },
    ownedState: {
      get: async (key) =>
        getJson<PluginStateSnapshot>(
          `SELECT body FROM ${db.prefix}tessar_owned_states WHERE owner_key=?`,
          ownerKey(key),
        ),
      compareAndSet: async (state, expected) =>
        transaction(db, () => {
          if (!["agent", "session"].includes(state.ownerType))
            fail(
              ERROR_CODE.INVALID_CONFIGURATION,
              "Execution state must use checkpoints",
            );
          const key = ownerKey(state),
            old = getJson<PluginStateSnapshot>(
              `SELECT body FROM ${db.prefix}tessar_owned_states WHERE owner_key=?`,
              key,
            );
          if (
            (old?.revision ?? 0) !== expected ||
            state.revision !== expected + 1
          )
            fail(ERROR_CODE.COMMIT_CONFLICT, "Owned state revision changed");
          db.prepare(
            `INSERT INTO ${db.prefix}tessar_owned_states VALUES(?,?,?) ON CONFLICT(owner_key) DO UPDATE SET revision=excluded.revision,body=excluded.body`,
          ).run(key, state.revision, canonicalJson(state));
        }),
    },
    ownership: createOwnership(db),
    commits: {
      stage: async (batch) => {
        batch = immutable(batch);
        validateBatch(batch);
        const fingerprint = await commitFingerprint(batch);
        transaction(db, () => {
          const published = db
            .prepare(`SELECT fingerprint FROM ${db.prefix}tessar_commits WHERE id=?`)
            .get(batch.commitId) as { fingerprint: string } | undefined;
          if (published) {
            if (published.fingerprint !== fingerprint)
              fail(ERROR_CODE.COMMIT_CONFLICT, "commitId payload mismatch");
            return;
          }
          const old = getJson<CommitBatch>(
            `SELECT body FROM ${db.prefix}tessar_staging WHERE id=?`,
            batch.commitId,
          );
          if (old && canonicalJson(old) !== canonicalJson(batch))
            fail(ERROR_CODE.COMMIT_CONFLICT, "commitId payload mismatch");
          if (!old)
            db.prepare(`INSERT INTO ${db.prefix}tessar_staging VALUES(?,?,?)`).run(
              batch.commitId,
              canonicalJson(batch),
              fingerprint,
            );
        });
      },
      lookupCommit: async (id) =>
        getJson<CommitReceipt>(
          `SELECT body FROM ${db.prefix}tessar_commits WHERE id=?`,
          id,
        ),
      publish: async (request) =>
        transaction(db, () => {
          const prior = getJson<CommitReceipt>(
            `SELECT body FROM ${db.prefix}tessar_commits WHERE id=?`,
            request.commitId,
          );
          if (prior) {
            if (
              prior.threadId !== request.threadId ||
              prior.revision !== request.expectedRevision + 1
            )
              fail(ERROR_CODE.COMMIT_CONFLICT, "Commit request mismatch");
            return prior;
          }
          if (request.lease.threadId !== request.threadId)
            fail("OwnershipLost", "Lease belongs to another thread");
          assertOwnership(db, request.lease);
          const batch = getJson<CommitBatch>(
            `SELECT body FROM ${db.prefix}tessar_staging WHERE id=?`,
            request.commitId,
          );
          if (
            !batch ||
            batch.threadId !== request.threadId ||
            batch.expectedRevision !== request.expectedRevision
          )
            fail(ERROR_CODE.COMMIT_CONFLICT, "Missing staged batch");
          if (batch.lineage) {
            const parent = head(batch.lineage.parentThreadId);
            if (
              !parent ||
              parent.deleted ||
              checkpointRow(batch.lineage.sourceCheckpointId)?.thread_id !==
              parent.id
            )
              fail("ThreadNotFound", "Fork source is no longer available");
          }
          const old = head(batch.threadId),
            cp = batch.checkpoint;
          if (
            (old?.revision ?? 0) !== batch.expectedRevision ||
            old?.deleted ||
            cp.parentCheckpointId !== (old?.currentCheckpointId ?? null)
          )
            fail(ERROR_CODE.COMMIT_CONFLICT, "Head changed");
          if (checkpointRow(cp.id))
            fail(ERROR_CODE.COMMIT_CONFLICT, "Checkpoint ID already exists");
          // Look up only the records the checkpoint references, not every current record.
          const referenced = <K extends RecordKind>(kind: K, id: string) => {
            const entry = batch.records.find(
              (record) => record.kind === kind && record.id === id,
            );
            return entry
              ? (entry.data as RecordTypes[K])
              : getJson<RecordTypes[K]>(
                `SELECT body FROM ${db.prefix}tessar_${kind} WHERE thread_id=? AND id=? AND to_revision IS NULL`,
                cp.threadId,
                id,
              );
          };
          const stream = cp.execution
            ? referenced("streams", cp.execution.streamId)
            : null;
          if (cp.execution && !stream)
            fail(ERROR_CODE.COMMIT_CONFLICT, "Missing stream reference");
          if (
            cp.execution?.pendingInterruptId &&
            !referenced("interrupts", cp.execution.pendingInterruptId)
          )
            fail(ERROR_CODE.COMMIT_CONFLICT, "Missing interrupt reference");
          writeCheckpoint(db, cp);
          for (const kind of recordTables)
            writeVersions(
              db,
              kind,
              cp.threadId,
              cp.revision,
              batch.records
                .filter((entry) => entry.kind === kind)
                .map((entry) => ({
                  id: entry.id,
                  body: canonicalJson(entry.data),
                })),
            );
          const info = buildThreadInfo(batch, old, stream);
          db.prepare(
            `INSERT INTO ${db.prefix}tessar_threads VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,created_at=excluded.created_at,deleted=excluded.deleted`,
          ).run(
            info.id,
            canonicalJson(info),
            info.createdAt,
            Number(info.deleted),
          );
          if (info.deleted) {
            const selections = db
              .prepare(
                `SELECT body FROM ${db.prefix}tessar_sessions WHERE selected_thread_id=?`,
              )
              .all(info.id);
            for (const row of selections) {
              const session = JSON.parse(String((row as { body: string }).body)) as SessionRecord;
              const next = {
                ...session,
                selectedThreadId: null,
                revision: session.revision + 1,
                updatedAt: cp.createdAt,
              };
              db.prepare(
                `UPDATE ${db.prefix}tessar_sessions SET selected_thread_id=NULL,revision=?,updated_at=?,body=? WHERE id=?`,
              ).run(
                next.revision,
                next.updatedAt,
                canonicalJson(next),
                next.id,
              );
            }
          }
          const receipt = {
            commitId: batch.commitId,
            threadId: batch.threadId,
            revision: cp.revision,
            checkpointId: cp.id,
          };
          db.prepare(`INSERT INTO ${db.prefix}tessar_commits VALUES(?,?,?,?)`).run(
            batch.commitId,
            canonicalJson(receipt),
            String(
              (db
                .prepare(`SELECT fingerprint FROM ${db.prefix}tessar_staging WHERE id=?`)
                .get(batch.commitId) as { fingerprint: string }).fingerprint,
            ),
            cp.threadId,
          );
          // Also drop this Thread's batches staged against older revisions: they can never publish.
          db.prepare(
            `DELETE FROM ${db.prefix}tessar_staging WHERE json_extract(body,'$.threadId')=? AND json_extract(body,'$.expectedRevision')<?`,
          ).run(batch.threadId, cp.revision);
          assertOwnership(db, request.lease);
          return receipt;
        }),
    },
    close: async () => {
      closed = true;
    },
  }, () => closed, BACKEND_CLOSED);
}
