import type { Database } from "./database.js";
import {
  canonicalJson,
  fail,
  immutable,
  type Checkpoint,
  type CommitBatch,
  type MessageData,
  type RecordKind,
} from "@beavory/core";

const COMMIT_CONFLICT = "CommitConflict";

export const recordTables = [
  "streams",
  "turns",
  "model_attempts",
  "tool_executions",
  "interrupts",
] as const;
export type VersionTable = RecordKind | "messages";
interface Version { id: string; body: string; position?: number; data: object }

function insertVersion(db: Database, table: VersionTable, threadId: string, revision: number, { id, body, position, data }: Version): void {
  const value = data as { streamId?: string; turnId?: string; status?: string; createdAt?: string; startedAt?: string };
  db.prepare(
    `INSERT INTO ${db.prefix}${table}(thread_id,id,from_revision,to_revision,position,stream_id,turn_id,status,sort_date,body) VALUES(?,?,?,NULL,?,?,?,?,?,?)`,
  ).run(
    threadId,
    id,
    revision,
    position ?? null,
    value.streamId ?? null,
    value.turnId ?? null,
    value.status ?? null,
    value.createdAt ?? value.startedAt ?? "",
    body,
  );
}

/** Looks up only the records of the batch, never the others the Thread holds. */
export function writeRecords(db: Database, { threadId, checkpoint: { revision }, records }: CommitBatch): void {
  for (const { kind, id, data } of records) {
    const body = canonicalJson(data);
    const old = db
      .prepare(`SELECT body FROM ${db.prefix}${kind} WHERE thread_id=? AND id=? AND to_revision IS NULL`)
      .get(threadId, id) as { body: string } | undefined;
    if (old?.body === body) continue;
    if (old)
      db.prepare(
        `UPDATE ${db.prefix}${kind} SET to_revision=? WHERE thread_id=? AND id=? AND to_revision IS NULL`,
      ).run(revision, threadId, id);
    insertVersion(db, kind, threadId, revision, { id, body, data });
  }
}

/** Closes the messages after the kept ones, inserts the new ones and never reads those it keeps. */
export function writeCheckpoint(db: Database, { threadId, checkpoint: cp, messages: { keep, append, openToolCalls } }: CommitBatch): void {
  const parent = db
    .prepare(`SELECT message_count FROM ${db.prefix}checkpoints WHERE id=?`)
    .get(cp.parentCheckpointId ?? "") as { message_count: number } | undefined;
  const count = parent?.message_count ?? 0;
  if (keep > count) fail(COMMIT_CONFLICT, "Kept messages exceed the parent checkpoint");
  if (keep < count)
    db.prepare(`UPDATE ${db.prefix}messages SET to_revision=? WHERE thread_id=? AND position>=? AND to_revision IS NULL`)
      .run(cp.revision, threadId, keep);
  append.forEach((data, index) =>
    insertVersion(db, "messages", threadId, cp.revision, { id: data.id, body: canonicalJson(data), position: keep + index, data }));
  db.prepare(
    `INSERT INTO ${db.prefix}checkpoints(id,thread_id,revision,created_at,cause,message_count,open_tool_calls,body) VALUES(?,?,?,?,?,?,?,?)`,
  ).run(
    cp.id,
    threadId,
    cp.revision,
    cp.createdAt,
    cp.cause,
    keep + append.length,
    Number(openToolCalls),
    canonicalJson(cp),
  );
}

export function readVersions<T>(
  db: Database,
  table: VersionTable,
  threadId: string,
  revision: number,
  id?: string,
): T[] {
  return (
    db
      .prepare(
        `SELECT body FROM ${db.prefix}${table} WHERE thread_id=? AND from_revision<=? AND (to_revision IS NULL OR ?<to_revision)${id === undefined ? "" : " AND id=?"} ORDER BY ${table === "messages" ? "position" : "sort_date,id COLLATE BINARY"}`,
      )
      .all(threadId, revision, revision, ...(id === undefined ? [] : [id])) as { body: string }[]
  ).map((row) => immutable(JSON.parse(row.body)) as T);
}

export function hydrateCheckpoint(db: Database, body: string, messages = true): Checkpoint {
  const cp = JSON.parse(body) as Checkpoint;
  return immutable({
    ...cp,
    state: {
      ...cp.state,
      messages: messages ? readVersions<MessageData>(
        db,
        "messages",
        cp.threadId,
        cp.revision,
      ) : [],
    },
  });
}
