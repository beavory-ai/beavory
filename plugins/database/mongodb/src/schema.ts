import { MongoServerError, type Collection, type Document, type IndexDescription } from "mongodb";
import { fail } from "@tessar/core";
import type { Database } from "./database.js";
import { SIMPLE_COLLATION, type Row } from "./queries.js";
import { MONGO_ERROR_CODE } from "./error-codes.js";

const INVALID_CONFIGURATION = "InvalidConfiguration";

export interface StateSchema {
  threads: Collection<Row>;
  checkpoints: Collection<Row>;
  versions: Collection<Row>;
  sessions: Collection<Row>;
  owned: Collection<Row>;
  records: Collection<Row>;
  leases: Collection<Row>;
  commits: Collection<Row>;
  staging: Collection<Row>;
  pieces: Collection<Row>;
}

export async function initializeSchema({ database: db, prefix }: Database): Promise<StateSchema> {
  const hello = await db.command({ hello: 1 });
  if (!hello.setName && hello.msg !== "isdbgrid")
    fail(
      INVALID_CONFIGURATION,
      "MongoDB storage requires a replica set or sharded deployment supporting transactions",
    );
  const metadata = db.collection<{ _id: string; version: number }>(
    `${prefix}tessar_schema`,
  );
  const previous = await metadata.findOne({ _id: "schema" });
  if (previous && previous.version !== 1)
    fail(INVALID_CONFIGURATION, "Unsupported MongoDB schema version");
  const threads = db.collection<Row>(`${prefix}tessar_threads`),
    checkpoints = db.collection<Row>(`${prefix}tessar_checkpoints`),
    versions = db.collection<Row>(`${prefix}tessar_versions`),
    sessions = db.collection<Row>(`${prefix}tessar_sessions`),
    owned = db.collection<Row>(`${prefix}tessar_owned_states`),
    records = db.collection<Row>(`${prefix}tessar_records`),
    leases = db.collection<Row>(`${prefix}tessar_leases`),
    commits = db.collection<Row>(`${prefix}tessar_commits`),
    staging = db.collection<Row>(`${prefix}tessar_staging`),
    pieces = db.collection<Row>(`${prefix}tessar_staging_pieces`);
  // Create every collection before entering transactions (including otherwise unindexed ones), each with its indexes
  // in one createIndexes call, and the collections in parallel: sequential DDL made opening slow.
  await allSettled([
    createIndexed(db, threads, [
      { key: { deleted: 1, sortDate: 1, id: 1 } },
      { key: { scopeTokens: 1, deleted: 1, sortDate: 1, id: 1 } },
      { key: { parentThreadId: 1 } },
      { key: { sourceCheckpointId: 1 } },
    ]),
    createIndexed(db, checkpoints, [
      { key: { threadId: 1, revision: 1 }, unique: true },
      { key: { threadId: 1, sortDate: 1, id: 1 } },
    ]),
    createIndexed(db, versions, [
      { key: { threadId: 1, kind: 1, id: 1, fromRevision: 1 }, unique: true },
      { key: { threadId: 1, kind: 1, toRevision: 1, position: 1 } },
      { key: { threadId: 1, kind: 1, sortDate: 1, id: 1 } },
      { key: { kind: 1, id: 1, toRevision: 1 } },
    ]),
    createIndexed(db, sessions, [
      { key: { agentId: 1, scopeTokens: 1, sortDate: 1, id: 1 } },
      { key: { agentId: 1, sortDate: 1, id: 1 } },
      { key: { selectedThreadId: 1 } },
    ]),
    createIndexed(db, owned, []),
    createIndexed(db, records, [
      { key: { namespace: 1, sortDate: 1, id: 1 } },
      { key: { namespace: 1, scopeTokens: 1, sortDate: 1, id: 1 } },
    ]),
    createIndexed(db, leases, []),
    createIndexed(db, commits, [{ key: { threadId: 1 } }]),
    createIndexed(db, staging, [{ key: { threadId: 1 } }]),
    createIndexed(db, pieces, [{ key: { commitId: 1, kind: 1, position: 1 } }, { key: { threadId: 1 } }]),
  ]);
  await metadata.updateOne(
    { _id: "schema" },
    { $setOnInsert: { version: 1 } },
    { upsert: true },
  );
  const current = await metadata.findOne({ _id: "schema" });
  if (current?.version !== 1)
    fail(INVALID_CONFIGURATION, "Unsupported MongoDB schema version");
  return {
    threads,
    checkpoints,
    versions,
    sessions,
    owned,
    records,
    leases,
    commits,
    staging,
    pieces,
  };
}

export const GRAPH_COLLECTION = { RUNS: "graph_runs", STEPS: "graph_steps" } as const;
/** Transactions need existing collections, and identifiers and scope tokens need exact matching. */
async function createCollection(db: Database["database"], name: string): Promise<void> {
  try { await db.createCollection(name); }
  catch (error) { if (!(error instanceof MongoServerError && error.code === MONGO_ERROR_CODE.NAMESPACE_EXISTS)) throw error; }
  const [info] = await db.listCollections({ name }).toArray();
  const locale = (info as { options?: { collation?: { locale?: string } } } | undefined)?.options?.collation?.locale;
  if (locale !== undefined && locale !== SIMPLE_COLLATION.locale)
    fail(INVALID_CONFIGURATION, `${name} must use the simple collation, not ${locale}`);
}

/** Waits for every DDL call, then throws the first failure, so a caller's error handling never runs beside our DDL. */
async function allSettled(work: Promise<void>[]): Promise<void> {
  for (const result of await Promise.allSettled(work)) if (result.status === "rejected") throw result.reason;
}

/** Creates `collection` as createCollection() does, then its indexes in one call. */
async function createIndexed(
  db: Database["database"], collection: Collection<Row>, indexes: IndexDescription[],
): Promise<void> {
  await createCollection(db, collection.collectionName);
  if (indexes.length > 0) await collection.createIndexes(indexes);
}

/** Graph run collections; created on demand by the graph store, so state-only applications never get them. */
export async function initializeGraphSchema({ database: db, prefix }: Database): Promise<{ runs: Collection<Row>; steps: Collection<Row> }> {
  const hello = await db.command({ hello: 1 });
  if (!hello.setName && hello.msg !== "isdbgrid")
    fail(INVALID_CONFIGURATION, "MongoDB storage requires a replica set or sharded deployment supporting transactions");
  const runs = db.collection<Row>(`${prefix}tessar_${GRAPH_COLLECTION.RUNS}`),
    steps = db.collection<Row>(`${prefix}tessar_${GRAPH_COLLECTION.STEPS}`);
  await allSettled([
    createIndexed(db, runs, [
      { key: { graphId: 1, sortDate: -1, runId: -1 } },
      { key: { graphId: 1, status: 1, sortDate: -1, runId: -1 } },
      { key: { graphId: 1, scopeTokens: 1, sortDate: -1, runId: -1 } },
    ]),
    createIndexed(db, steps, [{ key: { graphId: 1, runId: 1, index: 1 } }]),
  ]);
  return { runs, steps };
}

/** The vector metadata and data collections, which transactions need to exist, and the data's sequence index. */
export async function initializeVectorSchema<Metadata extends Document, Data extends Document>(
  { database: db }: Database, collections: { metadata: Collection<Metadata>; data: Collection<Data> },
): Promise<void> {
  // Not createCollection(): its simple-collation check would newly reject existing vector collections.
  // shortcut: a pre-created collection with a non-simple collation makes id and filter-token matches in get, list and
  // delete follow that collation; adopt the check if vector stores get the state stores' collation contract.
  for (const collection of [collections.metadata, collections.data]) {
    try { await db.createCollection(collection.collectionName); }
    catch (error) { if (!(error instanceof MongoServerError && error.code === MONGO_ERROR_CODE.NAMESPACE_EXISTS)) throw error; }
  }
  await collections.data.createIndex({ sequence: 1 }, { name: "tessar_sequence", unique: true });
}

/** Starts building an Atlas Search or Vector Search index; one that already exists is left for the caller to validate. */
export async function createSearchIndex<Data extends Document>(
  data: Collection<Data>, name: string, type: "search" | "vectorSearch", definition: Document,
): Promise<void> {
  try { await data.createSearchIndex({ name, type, definition }); }
  catch (error) { if (!(error instanceof MongoServerError && error.code === MONGO_ERROR_CODE.INDEX_ALREADY_EXISTS)) throw error; }
}

/** The `$text` index for searchNative, which needs no Search deployment. */
export function createNativeTextIndex<Data extends Document>(data: Collection<Data>): Promise<unknown> {
  return data.createIndex({ text: "text" }, { name: "tessar_native", default_language: "none" });
}
