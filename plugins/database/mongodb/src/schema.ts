import { MongoServerError, type Collection, type Document, type IndexDescription } from "mongodb";
import { canonicalJson, fail } from "@tessar/core";
import type { Database } from "./database.js";
import { SIMPLE_COLLATION, type Row } from "./queries.js";
import { MONGO_ERROR_CODE } from "./error-codes.js";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const SCHEMA_VERSION = 1;
const SCHEMA = "schema";
/** Marks the documents of the schema collection as Tessar's: the application can have a collection of that name. */
const OWNER = "tessar";
/** The ids of the markers: each kind of storage has one, written before any data of that kind. */
const STORAGE_KIND = { STATE: "state", GRAPH: "graph", VECTORS: "vectors" } as const;
type StorageKind = (typeof STORAGE_KIND)[keyof typeof STORAGE_KIND];
/** `listCollections` calls everything else a view or a time series. */
const COLLECTION_TYPE = "collection";
/** Empty storage takes four rounds: collections, marker and indexes, a vector collection's row, and a last look. */
const OPENING_ROUNDS = 10;
const NAME_TAKEN: readonly unknown[] = [
  MONGO_ERROR_CODE.NAMESPACE_EXISTS, MONGO_ERROR_CODE.INDEX_OPTIONS_CONFLICT, MONGO_ERROR_CODE.INDEX_KEY_SPECS_CONFLICT, MONGO_ERROR_CODE.DUPLICATE_KEY,
];

interface Marker { _id: StorageKind; owner: string; version: number }

interface CollectionSchema {
  /** Without the namespace. */
  name: string;
  indexes?: readonly IndexDescription[];
}

type StateName = "threads" | "checkpoints" | "versions" | "sessions" | "owned" | "records" | "leases" | "commits" | "staging" | "pieces";
const STATE: Record<StateName, CollectionSchema> = {
  threads: {
    name: "threads", indexes: [
      { key: { deleted: 1, sortDate: 1, id: 1 } },
      { key: { scopeTokens: 1, deleted: 1, sortDate: 1, id: 1 } },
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
  staging: { name: "staging", indexes: [{ key: { threadId: 1 } }] },
  pieces: { name: "staging_pieces", indexes: [{ key: { commitId: 1, kind: 1, position: 1 } }, { key: { threadId: 1 } }] },
};

const GRAPH: Record<"runs" | "steps", CollectionSchema> = {
  runs: {
    name: "graph_runs", indexes: [
      { key: { graphId: 1, sortDate: -1, runId: -1 } },
      { key: { graphId: 1, status: 1, sortDate: -1, runId: -1 } },
      { key: { graphId: 1, scopeTokens: 1, sortDate: -1, runId: -1 } },
    ],
  },
  steps: { name: "graph_steps", indexes: [{ key: { graphId: 1, runId: 1, index: 1 } }] },
};

const VECTOR_COLLECTIONS = "vector_collections";
const SEQUENCE_INDEX: IndexDescription = { key: { sequence: 1 }, name: "sequence", unique: true };
/** `{ text: "text" }`, written as `listIndexes` returns it. */
const NATIVE_TEXT_INDEX: IndexDescription = { key: { _fts: "text", _ftsx: 1 }, name: "native", weights: { text: 1 }, default_language: "none" };

export type StateSchema = Record<StateName, Collection<Row>>;

export async function initializeSchema(db: Database): Promise<StateSchema> {
  await assertTransactions(db);
  await openStorage(() => missingParts(db, STORAGE_KIND.STATE, Object.values(STATE)));
  return collectionsOf(db, STATE);
}

/** Graph run collections; created on demand by the graph store, so state-only applications never get them. */
export async function initializeGraphSchema(db: Database): Promise<Record<keyof typeof GRAPH, Collection<Row>>> {
  await assertTransactions(db);
  await openStorage(() => missingParts(db, STORAGE_KIND.GRAPH, Object.values(GRAPH)));
  return collectionsOf(db, GRAPH);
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

export const vectorCollections = ({ database, prefix }: Database): Collection<VectorCollectionRow> => database.collection(prefix + VECTOR_COLLECTIONS);

/** Opens the shared collection of vector collections, one collection's data, named `data`, and its row. */
export async function initializeVectorSchema(db: Database, collection: string, data: string, model: string): Promise<void> {
  await openStorage(async () => {
    const missing = await missingParts(db, STORAGE_KIND.VECTORS, [{ name: VECTOR_COLLECTIONS }, { name: data, indexes: [SEQUENCE_INDEX] }]);
    const row = await markOf(db, () => primary<VectorCollectionRow>(db, VECTOR_COLLECTIONS).findOne({ _id: collection }), [data],
      `without its document in "${db.prefix}${VECTOR_COLLECTIONS}"`);
    // The row comes after the marker, which must be there before any data.
    return missing.length || row ? missing
      : [() => vectorCollections(db).insertOne({ _id: collection, model, dimensions: null, sequence: 0 })];
  });
}

/** The `$text` index for searchNative, which needs no Search deployment. */
export async function createNativeTextIndex(db: Database, data: string): Promise<void> {
  await openStorage(() => missingIndexes(db, { name: data, indexes: [NATIVE_TEXT_INDEX] }));
}

/** Starts building an Atlas Search or Vector Search index; one that already exists is left for the caller to validate. */
export async function createSearchIndex<Data extends Document>(
  data: Collection<Data>, name: string, type: "search" | "vectorSearch", definition: Document,
): Promise<void> {
  try { await data.createSearchIndex({ name, type, definition }); }
  catch (error) { if (!(error instanceof MongoServerError && error.code === MONGO_ERROR_CODE.INDEX_ALREADY_EXISTS)) throw error; }
}

/** Creates one missing part of a storage. */
type Step = () => Promise<unknown>;

/**
 * Opens one kind of storage. `inspect` only reads: it refuses what is not Tessar's and returns a step for each missing part.
 * MongoDB has no lock for this, so after the steps another look decides: a name someone else took meanwhile is then either
 * refused or a part that another opening created.
 */
async function openStorage(inspect: () => Promise<Step[]>): Promise<void> {
  let refusal = "";
  for (let round = 0; round < OPENING_ROUNDS; round++) {
    const missing = await inspect();
    if (!missing.length) return;
    // Waits for every step, so a caller's error handling never runs beside our DDL.
    for (const result of await Promise.allSettled(missing.map((step) => step()))) {
      if (result.status === "fulfilled") continue;
      if (!(result.reason instanceof MongoServerError && NAME_TAKEN.includes(result.reason.code))) throw result.reason;
      refusal = ": " + result.reason.message;
    }
  }
  fail(INVALID_CONFIGURATION, `MongoDB does not accept a collection or index Tessar needs${refusal}`);
}

/** Reads that decide who owns a collection go to the primary: a secondary can show data before its marker. */
const primary = <T extends Document>({ database, prefix }: Database, name: string) => database.collection<T>(prefix + name, { readPreference: "primary" });

function taken(db: Database, name: string, reason: string): never {
  fail(INVALID_CONFIGURATION, `The MongoDB database already has a collection or view "${db.prefix}${name}" ${reason}; set the namespace option to give Tessar's collections names of their own`);
}

/**
 * What is missing of one kind of storage. A collection has no columns that show who made it, so Tessar writes a marker before
 * any data of a kind: documents without the marker are the application's. An empty collection is used as it is.
 */
async function missingParts(db: Database, kind: StorageKind, schemas: readonly CollectionSchema[]): Promise<Step[]> {
  const names = [SCHEMA, ...schemas.map(({ name }) => name)];
  const infos = await db.database.listCollections({ name: { $in: names.map((name) => db.prefix + name) } }).toArray();
  const existing = new Map(infos.map((info) => [info.name.slice(db.prefix.length), info]));
  for (const [name, { type }] of existing) if (type !== COLLECTION_TYPE) taken(db, name, `that is a ${type}`);
  const present = schemas.filter(({ name }) => existing.has(name));
  const marker = await markOf(db, () => readMarker(db, kind), present.map(({ name }) => name), "with documents that Tessar did not write");
  if (marker && marker.version !== SCHEMA_VERSION) fail(INVALID_CONFIGURATION, `Unsupported MongoDB schema version in "${db.prefix}${SCHEMA}"`);
  // Identifiers and scope tokens need exact matching.
  for (const { name, options } of infos as { name: string; options?: { collation?: { locale?: string } } }[]) {
    const locale = options?.collation?.locale;
    if (locale !== undefined && locale !== SIMPLE_COLLATION.locale) fail(INVALID_CONFIGURATION, `${name} must use the simple collation, not ${locale}`);
  }
  const indexes = (await Promise.all(present.map((schema) => missingIndexes(db, schema)))).flat();
  // Transactions need existing collections. Creating one can succeed although it appeared since the listing, so the next
  // round looks at it before anything else changes.
  const missing = names.filter((name) => !existing.has(name));
  if (missing.length) return missing.map((name) => () => db.database.createCollection(db.prefix + name));
  return marker ? indexes : [...indexes, () => primary<Marker>(db, SCHEMA).insertOne({ _id: kind, owner: OWNER, version: SCHEMA_VERSION })];
}

/**
 * The document that Tessar writes before any data in the collections `names`. Without it their documents are the application's.
 * It is read again after the documents: another opening may have written both since the first read.
 */
async function markOf<T>(db: Database, read: () => Promise<T | null>, names: readonly string[], reason: string): Promise<T | null> {
  const mark = await read();
  if (mark) return mark;
  const documents = await Promise.all(names.map((name) => primary(db, name).findOne({}, { projection: { _id: 1 } })));
  const later = await read(), holder = names.find((_, index) => documents[index]);
  if (!later && holder !== undefined) taken(db, holder, reason);
  return later;
}

/** The marker of `kind`. A document of the application in the schema collection is refused. */
async function readMarker(db: Database, kind: StorageKind): Promise<Marker | null> {
  // Two documents are enough: at most one of them is the marker.
  const documents = await primary<Marker>(db, SCHEMA).find({ $or: [{ _id: kind }, { owner: { $ne: OWNER } }] }).limit(2).toArray();
  if (documents.some(({ owner }) => owner !== OWNER)) taken(db, SCHEMA, "with documents that Tessar did not write");
  return documents[0] ?? null;
}

const indexName = ({ name, key }: IndexDescription) => name ?? Object.entries(key).flat().join("_");
/** What an index does, without its name and the server's own fields. */
const indexRule = ({ key, unique, sparse, partialFilterExpression, collation, expireAfterSeconds, weights, default_language }: IndexDescription) =>
  canonicalJson([Object.entries(key), unique ?? false, sparse ?? false, partialFilterExpression ?? null, collation ?? null, expireAfterSeconds ?? null, weights ?? null, default_language ?? null]);

async function missingIndexes(db: Database, { name, indexes = [] }: CollectionSchema): Promise<Step[]> {
  if (!indexes.length) return [];
  const collection = primary(db, name), existing = await collection.indexes() as IndexDescription[];
  const rules = existing.map(indexRule), missing = indexes.filter((index) => !rules.includes(indexRule(index)));
  // A collection can have one text index only, whatever its name.
  const conflict = existing.find((other) => missing.some((index) => other.name === indexName(index) || ("_fts" in other.key && "_fts" in index.key)));
  if (conflict) taken(db, name, `with an index "${conflict.name}" that Tessar did not create`);
  return missing.length ? [() => collection.createIndexes(missing.map((index) => ({ ...index, name: indexName(index) })))] : [];
}
