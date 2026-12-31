import type { PoolClient } from "pg";
import {
  canonicalJson,
  fail,
  immutable,
  type Checkpoint,
  type CommitBatch,
  type MessageData,
  type RecordKind,
} from "@beavory/core";
import type { Database } from "./database.js";
import { select } from "./queries.js";
import { MESSAGES, recordTables } from "./schema.js";

const COMMIT_CONFLICT = "CommitConflict";
export type VersionTable = RecordKind | typeof MESSAGES;

/** The entries of a commit, bound as one JSON array: any number of them takes one statement. */
const ENTRIES = "jsonb_to_recordset($3::jsonb) AS entry(kind text,id text,position integer,stream_id text,turn_id text,status text,sort_date text,body jsonb)";

function entry(kind: VersionTable, id: string, data: object, position?: number) {
  const value = data as { streamId?: string; turnId?: string; status?: string; createdAt?: string; startedAt?: string };
  return {
    kind, id, position, stream_id: value.streamId, turn_id: value.turnId, status: value.status,
    sort_date: value.createdAt ?? value.startedAt ?? "", body: data,
  };
}

const insertVersions = (db: Database, kind: VersionTable) =>
  `INSERT INTO ${db.table(kind)}(thread_id,id,from_revision,position,stream_id,turn_id,status,sort_date,body)
    SELECT $1::text,id,$2::integer,position,stream_id,turn_id,status,sort_date,body FROM ${ENTRIES} WHERE kind='${kind}'`;

/** Looks up only the records of the batch, never the others the Thread holds. */
export async function writeRecords(
  db: Database,
  client: PoolClient,
  { threadId, checkpoint: { revision }, records }: CommitBatch,
): Promise<void> {
  const kinds = recordTables.filter((kind) => records.some((record) => record.kind === kind));
  if (!kinds.length) return;
  const values = [threadId, revision, JSON.stringify(records.map(({ kind, id, data }) => entry(kind, id, data)))];
  // One round trip for all kinds: PostgreSQL runs every writing WITH query to its end.
  const forEachKind = (statement: (kind: RecordKind) => string) =>
    client.query(`WITH ${kinds.map((kind) => `${kind}_written AS (${statement(kind)})`).join(",")} SELECT 1`, values);
  await forEachKind((kind) => `UPDATE ${db.table(kind)} AS stored SET to_revision=$2::integer FROM ${ENTRIES}
    WHERE entry.kind='${kind}' AND stored.thread_id=$1::text AND stored.id=entry.id AND stored.to_revision IS NULL AND stored.body<>entry.body`);
  // A record that still has a current version is the same as the stored one.
  await forEachKind((kind) => `${insertVersions(db, kind)} ON CONFLICT(thread_id,id) WHERE to_revision IS NULL DO NOTHING`);
}

/** Closes the messages after the kept ones, inserts the new ones and never reads those it keeps. */
export async function writeCheckpoint(
  db: Database,
  client: PoolClient,
  { threadId, checkpoint: cp, messages: { keep, append, openToolCalls } }: CommitBatch,
): Promise<void> {
  const { rows } = await client.query(
    `SELECT message_count FROM ${db.table("checkpoints")} WHERE id=$1`,
    [cp.parentCheckpointId],
  );
  const count: number = rows[0]?.message_count ?? 0;
  if (keep > count) fail(COMMIT_CONFLICT, "Kept messages exceed the parent checkpoint");
  if (keep < count)
    await client.query(
      `UPDATE ${db.table(MESSAGES)} SET to_revision=$1 WHERE thread_id=$2 AND position>=$3 AND to_revision IS NULL`,
      [cp.revision, threadId, keep],
    );
  if (append.length)
    await client.query(insertVersions(db, MESSAGES), [
      threadId,
      cp.revision,
      JSON.stringify(append.map((data, index) => entry(MESSAGES, data.id, data, keep + index))),
    ]);
  await client.query(
    `INSERT INTO ${db.table("checkpoints")}(id,thread_id,revision,created_at,cause,message_count,open_tool_calls,body) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [cp.id, threadId, cp.revision, cp.createdAt, cp.cause, keep + append.length, openToolCalls, canonicalJson(cp)],
  );
}
export async function readVersions<T>(
  db: Database,
  client: PoolClient,
  name: VersionTable,
  threadId: string,
  revision: number,
  id?: string,
): Promise<T[]> {
  const rows = await select(
    client,
    `SELECT body FROM ${db.table(name)} WHERE thread_id=$1 AND from_revision<=$2 AND (to_revision IS NULL OR $2<to_revision)${id === undefined ? "" : " AND id=$3"} ORDER BY ${name === MESSAGES ? "position" : 'sort_date,id COLLATE "C"'}`,
    id === undefined ? [threadId, revision] : [threadId, revision, id],
  );
  return rows.map((row) => immutable(row.body) as T);
}
export async function hydrate(
  db: Database,
  client: PoolClient,
  cp: Checkpoint,
  messages = true,
): Promise<Checkpoint> {
  return immutable({
    ...cp,
    state: {
      ...cp.state,
      messages: messages ? await readVersions<MessageData>(
        db,
        client,
        MESSAGES,
        cp.threadId,
        cp.revision,
      ) : [],
    },
  });
}
