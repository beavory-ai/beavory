import type { Collection, ClientSession, Filter } from "mongodb";
import {
  canonicalJson,
  fail,
  immutable,
  type Checkpoint,
  type CommitBatch,
  type MessageData,
  type RecordKind,
} from "@beavory/core";
import { decode, type Row } from "./queries.js";

const COMMIT_CONFLICT = "CommitConflict";
export const MESSAGES = "messages";
export type VersionKind = RecordKind | typeof MESSAGES;

export const interval = (
  threadId: string,
  kind: VersionKind,
  revision: number,
): Filter<Row> => ({
  threadId,
  kind,
  fromRevision: { $lte: revision },
  $or: [{ toRevision: null }, { toRevision: { $gt: revision } }],
});
export async function readVersions<T>(
  versions: Collection<Row>,
  kind: VersionKind,
  threadId: string,
  revision: number,
  session: ClientSession,
): Promise<T[]> {
  return (
    await versions
      .find(interval(threadId, kind, revision), { session })
      .sort(kind === MESSAGES ? { position: 1 } : { sortDate: 1, id: 1 })
      .toArray()
  ).map((row) => decode<T>(row)!);
}
export async function hydrateCheckpoint(
  versions: Collection<Row>,
  row: Row,
  session: ClientSession,
  messages = true,
): Promise<Checkpoint> {
  const cp = decode<Checkpoint>(row)!;
  return immutable({
    ...cp,
    state: {
      ...cp.state,
      messages: messages ? await readVersions<MessageData>(
        versions,
        MESSAGES,
        cp.threadId,
        cp.revision,
        session,
      ) : [],
    },
  });
}

function version(
  { threadId, checkpoint: { revision } }: CommitBatch,
  kind: VersionKind,
  id: string,
  data: object,
  position: number | null = null,
): Row {
  const value = data as { agentId?: string; streamId?: string; turnId?: string; status?: string; createdAt?: string; startedAt?: string };
  return {
    _id: canonicalJson([threadId, kind, id, revision]),
    threadId,
    kind,
    id,
    fromRevision: revision,
    toRevision: null,
    position,
    streamId: value.streamId ?? null,
    turnId: value.turnId ?? null,
    status: value.status ?? null,
    ...(kind === "streams" ? { agentId: value.agentId } : {}),
    sortDate: value.createdAt ?? value.startedAt ?? "",
    body: canonicalJson(data),
  };
}

/** Looks up only the records of the batch, never the others the Thread holds. */
export async function writeRecords(
  versions: Collection<Row>,
  batch: CommitBatch,
  session: ClientSession,
): Promise<void> {
  if (!batch.records.length) return;
  const rows = batch.records.map(({ kind, id, data }) => version(batch, kind, id, data));
  const ids = Map.groupBy(rows, (row) => row.kind as RecordKind);
  const key = (row: Row) => canonicalJson([row.kind, row.id]);
  const stored = await versions
    .find(
      { $or: [...ids].map(([kind, rows]) => ({ threadId: batch.threadId, kind, id: { $in: rows.map((row) => row.id) }, toRevision: null })) },
      { session, projection: { kind: 1, id: 1, body: 1 } },
    )
    .toArray();
  const current = new Map(stored.map((row) => [key(row), row]));
  const changed = rows.filter((row) => current.get(key(row))?.body !== row.body);
  const closed = changed.flatMap((row) => current.get(key(row))?._id ?? []);
  if (closed.length)
    await versions.updateMany(
      { _id: { $in: closed } },
      { $set: { toRevision: batch.checkpoint.revision } },
      { session },
    );
  if (changed.length) await versions.insertMany(changed, { session });
}

/** Closes the messages after the kept ones, inserts the new ones and never reads those it keeps. */
export async function writeCheckpoint(
  checkpoints: Collection<Row>,
  versions: Collection<Row>,
  batch: CommitBatch,
  session: ClientSession,
): Promise<void> {
  const { threadId, checkpoint: cp, messages: { keep, append, openToolCalls } } = batch;
  const parent = cp.parentCheckpointId === null
    ? null
    : await checkpoints.findOne({ _id: cp.parentCheckpointId }, { session, projection: { messageCount: 1 } });
  const count: number = parent?.messageCount ?? 0;
  if (keep > count) fail(COMMIT_CONFLICT, "Kept messages exceed the parent checkpoint");
  if (keep < count)
    await versions.updateMany(
      { threadId, kind: MESSAGES, toRevision: null, position: { $gte: keep } },
      { $set: { toRevision: cp.revision } },
      { session },
    );
  // Each message has its own document: a history can exceed 16 MiB.
  if (append.length)
    await versions.insertMany(
      append.map((message, index) => version(batch, MESSAGES, message.id, message, keep + index)),
      { session },
    );
  await checkpoints.insertOne(
    {
      _id: cp.id,
      id: cp.id,
      threadId,
      revision: cp.revision,
      sortDate: cp.createdAt,
      cause: cp.cause,
      messageCount: keep + append.length,
      openToolCalls,
      body: canonicalJson(cp),
    },
    { session },
  );
}
