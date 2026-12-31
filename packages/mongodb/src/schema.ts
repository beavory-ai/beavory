import { MongoServerError, type Collection, type Document, type IndexDescription } from "mongodb";
import { canonicalJson, fail, BeavoryError } from "@beavory/core";
import type { Database } from "./database.js";
import type { Row } from "./queries.js";
import { MONGO_ERROR_CODE } from "./error-codes.js";
import { isDuplicateKey, retryOpening, transaction } from "./transaction.js";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const SCHEMA_VERSION = 1;
const SCHEMA = "schema";
/** Marks the documents of the schema collection as Beavory's: the application can have a collection of that name. */
const OWNER = "beavory";
/** The ids of the markers: each kind of storage has one, written in the transaction that creates its collections. */
const STORAGE_KIND = { STATE: "state", GRAPH: "graph", EVALS: "evals", VECTORS: "vectors" } as const;
type StorageKind = (typeof STORAGE_KIND)[keyof typeof STORAGE_KIND];
/** `listCollections` calls everything else a view or a time series. */
const COLLECTION_TYPE = "collection";

interface CollectionSchema {
  /** Without the namespace. */
  name: string;
  indexes?: readonly IndexDescription[];
}

type StateName = "threads" | "checkpoints" | "versions" | "sessions" | "owned" | "records" | "leases" | "commits";
const STATE: Record<StateName, CollectionSchema> = {
  threads: {
    name: "threads", indexes: [
      { key: { agentId: 1, deleted: 1, sortDate: 1, id: 1 } },
      { key: { agentId: 1, scopeTokens: 1, deleted: 1, sortDate: 1, id: 1 } },
      { key: { parentThreadId: 1 } },
      { key: { sourceCheckpointId: 1 } },
    ],
  },
  checkpoints: {
    name: "checkpoints", indexes: [
      { key: { threadId: 1, revision: 1 }, unique: true },
      { key: { threadId: 1, sortDate: 1, id: 1 } },
    ],
  },
  versions: {
    name: "versions", indexes: [
      { key: { threadId: 1, kind: 1, id: 1, fromRevision: 1 }, unique: true },
      { key: { threadId: 1, kind: 1, toRevision: 1, position: 1 } },
      { key: { threadId: 1, kind: 1, sortDate: 1, id: 1 } },
      { key: { kind: 1, id: 1, toRevision: 1 } },
      // executions.listStreams reads one Agent's executions across Threads; only they have an agentId.
      { key: { agentId: 1, toRevision: 1, sortDate: -1, id: -1 }, partialFilterExpression: { agentId: { $exists: true } } },
      { key: { agentId: 1, toRevision: 1, status: 1, sortDate: -1, id: -1 }, partialFilterExpression: { agentId: { $exists: true } } },
    ],
  },
  sessions: {
    name: "sessions", indexes: [
      { key: { agentId: 1, scopeTokens: 1, sortDate: 1, id: 1 } },
      { key: { agentId: 1, sortDate: 1, id: 1 } },
      { key: { selectedThreadId: 1 } },
    ],
  },
  owned: { name: "owned_states" },
  records: {
    name: "records", indexes: [
      { key: { namespace: 1, sortDate: 1, id: 1 } },
      { key: { namespace: 1, scopeTokens: 1, sortDate: 1, id: 1 } },
    ],
  },
  leases: { name: "leases" },
  commits: { name: "commits", indexes: [{ key: { threadId: 1 } }] },
};

const GRAPH: Record<"runs" | "steps" | "agents", CollectionSchema> = {
  runs: {
    name: "graph_runs", indexes: [
      { key: { graphId: 1, sortDate: -1, runId: -1 } },
      { key: { graphId: 1, status: 1, sortDate: -1, runId: -1 } },
      { key: { graphId: 1, scopeTokens: 1, sortDate: -1, runId: -1 } },
    ],
  },
  steps: { name: "graph_steps", indexes: [{ key: { graphId: 1, runId: 1, index: 1 } }] },
  agents: { name: "graph_agents", indexes: [{ key: { graphId: 1, runId: 1, index: 1, sortDate: 1, id: 1 } }] },
};

const EVALS: Record<"datasets" | "cases" | "experiments" | "results" | "monitors" | "runScores", CollectionSchema> = {
  datasets: {
    name: "eval_datasets", indexes: [
      { key: { sortDate: 1, _id: 1 } },
      { key: { agentId: 1, sortDate: 1, _id: 1 } },
      { key: { scopeTokens: 1, sortDate: 1, _id: 1 } },
    ],
  },
  cases: { name: "eval_cases", indexes: [{ key: { datasetId: 1, sortDate: 1, _id: 1 } }] },
  experiments: { name: "eval_experiments", indexes: [{ key: { datasetId: 1, sortDate: 1, _id: 1 } }] },
  results: {
    name: "eval_results", indexes: [
      { key: { experimentId: 1, sortDate: 1, _id: 1 } },
      { key: { experimentId: 1, status: 1, sortDate: 1, _id: 1 } },
    ],
  },
  monitors: { name: "eval_monitors", indexes: [] },
  // `sortDate` is when the run started; `scorer` and `passed` are empty for null.
  runScores: {
    name: "eval_run_scores", indexes: [
      { key: { agentId: 1, sortDate: 1, _id: 1 } },
      { key: { agentId: 1, passed: 1, sortDate: 1, _id: 1 } },
      { key: { streamId: 1 } },
    ],
  },
};

const VECTOR_COLLECTIONS = "vector_collections";
const SEQUENCE_INDEX: IndexDescription = { key: { sequence: 1 }, name: "sequence", unique: true };
/** `{ text: "text" }`, written as `listIndexes` returns it. */
const NATIVE_TEXT_INDEX: IndexDescription = { key: { _fts: "text", _ftsx: 1 }, name: "native", weights: { text: 1 }, default_language: "none" };

export type StateSchema = Record<StateName, Collection<Row>>;

export async function initializeSchema(db: Database): Promise<StateSchema> {
  await assertTransactions(db);
  await retryOpening(() => openParts(db, [kindOf(STORAGE_KIND.STATE, Object.values(STATE))]));
  return collectionsOf(db, STATE);
}

/** Graph run collections; created on demand by the graph store, so state-only applications never get them. */
export async function initializeGraphSchema(db: Database): Promise<Record<keyof typeof GRAPH, Collection<Row>>> {
  await assertTransactions(db);
  await retryOpening(() => openParts(db, [kindOf(STORAGE_KIND.GRAPH, Object.values(GRAPH))]));
  return collectionsOf(db, GRAPH);
}

/** Evaluation collections; created on demand by the eval store, so other applications never get them. */
export async function initializeEvalSchema(db: Database): Promise<Record<keyof typeof EVALS, Collection<Row>>> {
  await assertTransactions(db);
  await retryOpening(() => openParts(db, [kindOf(STORAGE_KIND.EVALS, Object.values(EVALS))]));
  return collectionsOf(db, EVALS);
}

function collectionsOf<K extends string>({ database, prefix }: Database, schemas: Record<K, CollectionSchema>): Record<K, Collection<Row>> {
  return Object.fromEntries(Object.entries<CollectionSchema>(schemas).map(([key, { name }]) => [key, database.collection<Row>(prefix + name)])) as Record<K, Collection<Row>>;
}

async function assertTransactions({ database }: Database): Promise<void> {
  const hello = await database.command({ hello: 1 });
  if (!hello.setName && hello.msg !== "isdbgrid")
    fail(INVALID_CONFIGURATION, "MongoDB storage requires a replica set or sharded deployment supporting transactions");
}

/** One vector collection as the shared `vector_collections` describes it. */
export interface VectorCollectionRow {
  _id: string;
  model: string;
  dimensions: number | null;
  sequence: number;
}

/** Read from the primary: a secondary may not have a row yet that was just created or found. */
export const vectorCollections = (db: Database): Collection<VectorCollectionRow> => primary(db, VECTOR_COLLECTIONS);

/** Opens the shared collection of vector collections, and one collection's data, named `data`, with its row. */
export async function initializeVectorSchema(db: Database, collection: string, data: string, model: string): Promise<void> {
  const row: VectorCollectionRow = { _id: collection, model, dimensions: null, sequence: 0 };
  await retryOpening(() => openParts(db, [
    kindOf(STORAGE_KIND.VECTORS, [{ name: VECTOR_COLLECTIONS }]),
    { schemas: [{ name: data, indexes: [SEQUENCE_INDEX] }], markedIn: VECTOR_COLLECTIONS, mark: row },
  ]));
}

/** The `$text` index for searchNative, which needs no Search deployment. */
export async function createNativeTextIndex(db: Database, data: string): Promise<void> {
  await retryOpening(() => createMissingIndexes(db, [{ name: data, indexes: [NATIVE_TEXT_INDEX] }]));
}

/** Starts building an Atlas Search or Vector Search index; one that already exists is left for the caller to validate. */
export async function createSearchIndex<Data extends Document>(
  data: Collection<Data>, name: string, type: "search" | "vectorSearch", definition: Document,
): Promise<void> {
  try { await data.createSearchIndex({ name, type, definition }); }
  catch (error) { if (!(error instanceof MongoServerError && error.code === MONGO_ERROR_CODE.INDEX_ALREADY_EXISTS)) throw error; }
}

/** Collections that one transaction creates together with the document `mark`: all of them exist and are Beavory's, or none does. */
interface Part {
  schemas: readonly CollectionSchema[];
  markedIn: string;
  mark: Document & { _id: string };
}

const kindOf = (kind: StorageKind, schemas: readonly CollectionSchema[]): Part =>
  ({ schemas, markedIn: SCHEMA, mark: { _id: kind, owner: OWNER, version: SCHEMA_VERSION } });

const primary = <T extends Document>({ database, prefix }: Database, name: string) => database.collection<T>(prefix + name, { readPreference: "primary" });

function taken(db: Database, name: string, reason: string): never {
  fail(INVALID_CONFIGURATION, `The MongoDB database already has a collection or view "${db.prefix}${name}" ${reason}; set the namespace option to give Beavory's collections names of their own`);
}

/** Which of `names` exist, read from the primary as the marks are. Refuses what is no collection. */
async function presentOf(db: Database, names: readonly string[]): Promise<Set<string>> {
  const infos = await db.database.listCollections({ name: { $in: names.map((name) => db.prefix + name) } }, { readPreference: "primary" }).toArray();
  const other = infos.find(({ type }) => type !== COLLECTION_TYPE);
  if (other) taken(db, other.name.slice(db.prefix.length), `that is a ${other.type}`);
  return new Set(infos.map(({ name }) => name.slice(db.prefix.length)));
}

/** Checks the parts, each only after the one before it, then creates what is missing. Complete storage is only read. */
async function openParts(db: Database, parts: readonly Part[]): Promise<void> {
  const names = [SCHEMA, ...parts.flatMap(({ schemas }) => schemas.map(({ name }) => name))];
  let present = await presentOf(db, names);
  // One more than Beavory's markers: with that many documents, one is not Beavory's.
  const markers = present.has(SCHEMA) ? await primary<Part["mark"]>(db, SCHEMA).find().limit(Object.keys(STORAGE_KIND).length + 1).toArray() : [];
  if (present.has(SCHEMA) && (!markers.length || markers.some(({ owner }) => owner !== OWNER))) taken(db, SCHEMA, "that Beavory did not create");
  const absent: Part[] = [], existing: CollectionSchema[] = [];
  for (const part of parts) {
    const { schemas, markedIn, mark } = part;
    const found = markedIn === SCHEMA ? markers.find(({ _id }) => _id === mark._id)
      : present.has(markedIn) && await primary<Part["mark"]>(db, markedIn).findOne({ _id: mark._id });
    if (found && markedIn === SCHEMA && found.version !== SCHEMA_VERSION)
      fail(INVALID_CONFIGURATION, `Unsupported MongoDB schema version in "${db.prefix}${SCHEMA}"`);
    if (!found) {
      const foreign = schemas.find(({ name }) => present.has(name));
      if (foreign) taken(db, foreign.name, "that Beavory did not create");
      absent.push(part);
      continue;
    }
    const isMissing = ({ name }: CollectionSchema) => !present.has(name);
    // Another opening can create the part after the list and before its mark is read: a list read after the mark is final.
    if (schemas.some(isMissing)) present = await presentOf(db, names);
    const missing = schemas.find(isMissing);
    if (missing)
      fail(INVALID_CONFIGURATION, `The MongoDB collection "${db.prefix}${missing.name}" is missing, though "${db.prefix}${markedIn}" says that Beavory created it`);
    existing.push(...schemas);
  }
  await createMissingIndexes(db, existing);
  if (absent.length) await createParts(db, absent, !present.has(SCHEMA));
}

/** A collection that someone else creates or fills meanwhile aborts the transaction, which then leaves nothing behind. */
async function createParts(db: Database, parts: readonly Part[], withSchema: boolean): Promise<void> {
  await transaction(db, async (session) => {
    for (const { name, indexes = [] } of [...(withSchema ? [{ name: SCHEMA }] : []), ...parts.flatMap<CollectionSchema>(({ schemas }) => schemas)]) {
      await db.database.createCollection(db.prefix + name, { session });
      if (indexes.length) await primary(db, name).createIndexes(indexes.map(named), { session });
    }
    for (const { markedIn, mark } of parts) await primary<Part["mark"]>(db, markedIn).insertOne(mark, { session });
  }, "local");
}

const named = (index: IndexDescription) => ({ ...index, name: index.name ?? Object.entries(index.key).flat().join("_") });
/** What an index does, without its name and the server's own fields. */
const indexRule = ({ key, unique, sparse, partialFilterExpression, collation, expireAfterSeconds, weights, default_language }: IndexDescription) =>
  canonicalJson([Object.entries(key), unique ?? false, sparse ?? false, partialFilterExpression ?? null, collation ?? null, expireAfterSeconds ?? null, weights ?? null, default_language ?? null]);

/** Outside a transaction, which can create indexes on new collections only. Checks every collection before it creates one index. */
async function createMissingIndexes(db: Database, schemas: readonly CollectionSchema[]): Promise<void> {
  const creations: (() => Promise<unknown>)[] = [];
  for (const { name, indexes } of schemas) {
    if (!indexes) continue;
    const collection = primary(db, name), existing = await collection.indexes() as IndexDescription[];
    const rules = existing.map(indexRule), missing = indexes.map(named).filter((index) => !rules.includes(indexRule(index)));
    // A collection can have one text index only, whatever its name.
    const conflict = existing.find((other) => missing.some((index) => other.name === index.name || ("_fts" in other.key && "_fts" in index.key)));
    if (conflict) taken(db, name, `with an index "${conflict.name}" that Beavory did not create`);
    if (missing.length) creations.push(async () => {
      try { await collection.createIndexes(missing); }
      catch (error) {
        if (!isDuplicateKey(error)) throw error;
        const unique = missing.filter((index) => index.unique).map((index) => `"${index.name}"`).join(", ");
        throw new BeavoryError(INVALID_CONFIGURATION, `The missing unique index ${unique} of the MongoDB collection "${db.prefix}${name}" cannot be built, because the collection holds duplicate values`, { cause: error });
      }
    });
  }
  for (const create of creations) await create();
}
