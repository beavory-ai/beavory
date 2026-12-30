import type { PoolClient } from "pg";
import { canonicalJson, fail, type ModelRef } from "@beavory/core";
import type { Database } from "./database.js";
import { retryTakenNames, transaction } from "./transaction.js";

export const recordTables = [
  "streams",
  "turns",
  "model_attempts",
  "tool_executions",
  "interrupts",
] as const;
export const MESSAGES = "messages";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const SCHEMA_VERSION = 1;
/** Every storage kind creates the PostgreSQL schema, so all of them open under one lock. */
const INITIALIZE_LOCK = "initialize";
/** The catalog's names of the types that are written differently in a column. */
const CATALOG_TYPE: Record<string, string> = { integer: "int4", bigint: "int8", bigserial: "int8", boolean: "bool" };
/** `pg_class.relkind`, and `type` for a type without a relation. */
const KIND_NAME: Record<string, string> = {
  r: "table", p: "partitioned table", f: "foreign table", v: "view", m: "materialized view",
  i: "index", I: "partitioned index", S: "sequence", c: "composite type", type: "type",
};
/** PostgreSQL cuts a longer name without an error. */
const MAX_NAME_BYTES = 63;
const TABLE_KIND = "r";
const INDEX_KIND = "i";

interface Index { name: string; unique?: true; on?: string }

interface Table {
  /** Without the prefix of the database. */
  name: string;
  /** Each starts with the column's name and type: they decide whether an existing table is Beavory's. */
  columns: readonly string[];
  constraints?: readonly string[];
  /** Named `<prefix><table>_<name>`. One without `on` is created later, but its name must be free from the start. */
  indexes?: readonly Index[];
}

export async function initializeSchema(db: Database): Promise<void> {
  const metadata = db.table("schema_metadata");
  const saveVersion: Step = (client) => client.query(`INSERT INTO ${metadata}(id,version) VALUES('postgresql',$1)`, [SCHEMA_VERSION]);
  await openStorage(db, async (client) => {
    const tables = stateTables(db), objects = await readObjects(client, db, tables);
    assertNames(db, objects, tables);
    if (!objects.size) return [async (client) => { await createTables(client, db, tables); await saveVersion(client); }];
    const { rows: [saved] } = await client.query(`SELECT version FROM ${metadata} WHERE id='postgresql'`);
    if (saved && saved.version !== SCHEMA_VERSION)
      fail(INVALID_CONFIGURATION, `Unsupported PostgreSQL schema version in table "${db.prefix}schema_metadata" of the schema "${db.schema}"; if the table is not Beavory's, set the namespace option or the schema option`);
    return [...(saved ? [] : [saveVersion]), ...missingIndexes(db, tables, objects)];
  });
}

/** Creates one missing part of a storage, in a transaction of its own. */
type Step = (client: PoolClient) => Promise<unknown>;

/**
 * Opens one kind of storage. `inspect` checks the names, refuses what is not Beavory's and returns a step for each missing part.
 * Complete storage is only read, without a lock. Otherwise every step runs under the lock all openings share, after a new
 * inspection, because another opening may have done it. That lock is never held together with the lock of a vector collection.
 */
async function openStorage(db: Database, inspect: (client: PoolClient) => Promise<Step[]>): Promise<void> {
  await retryTakenNames(async () => {
    let missing = await transaction(db, inspect);
    while (missing.length)
      missing = await transaction(db, async (client) => {
        const [step, ...rest] = await inspect(client);
        await step?.(client);
        return rest;
      }, [INITIALIZE_LOCK]);
  });
}

/**
 * Creates tables that do not exist, all with their indexes or none. `IF NOT EXISTS` would accept a table the application
 * created since the check.
 */
async function createTables(client: PoolClient, db: Database, tables: readonly Table[]): Promise<void> {
  const { rows } = await client.query("SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$1", [db.schema]);
  await client.query([
    ...(rows.length ? [] : [`CREATE SCHEMA "${db.schema}"`]),
    ...tables.flatMap((table) => [
      `CREATE TABLE ${db.table(table.name)}(${[...table.columns, ...table.constraints ?? []].join(",")})`,
      ...(table.indexes ?? []).filter(({ on }) => on).map((index) => createIndex(db, table, index)),
    ]),
  ].join(";\n"));
}

/** A step for each index an existing table lacks: locking several tables in one transaction deadlocks with commits. */
function missingIndexes(db: Database, tables: readonly Table[], objects: Map<string, DatabaseObject>): Step[] {
  return tables.flatMap((table) => (table.indexes ?? [])
    .filter(({ name, on }) => on && !objects.has(`${db.prefix}${table.name}_${name}`))
    .map((index): Step => (client) => client.query(createIndex(db, table, index))));
}

const createIndex = (db: Database, { name }: Table, index: Index) =>
  `CREATE ${index.unique ? "UNIQUE " : ""}INDEX "${db.prefix}${name}_${index.name}" ON ${db.table(name)}${index.on}`;

interface DatabaseObject { name: string; kind: string; indexed: string | null; columns: string[] | null }

/**
 * What holds the names `tables` need: relations of every kind share one name space per schema, and a table also needs
 * the type of its name. PostgreSQL moves an array type out of the way itself.
 */
async function readObjects(client: PoolClient, db: Database, tables: readonly Table[]): Promise<Map<string, DatabaseObject>> {
  const names = tables.map(({ name }) => db.prefix + name);
  const all = [...names, ...tables.flatMap(({ name, indexes = [] }) => indexes.map((index) => `${db.prefix}${name}_${index.name}`))];
  const long = all.find((name) => name.length > MAX_NAME_BYTES);
  if (long) fail(INVALID_CONFIGURATION, `The namespace is too long: PostgreSQL cuts names after ${MAX_NAME_BYTES} bytes, and "${long}" has ${long.length}`);
  const { rows } = await client.query(`SELECT c.relname::text AS name,c.relkind::text AS kind,
      (SELECT t.relname::text FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class t ON t.oid=i.indrelid WHERE i.indexrelid=c.oid) AS indexed,
      (SELECT array_agg(a.attname||' '||t.typname ORDER BY a.attnum) FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid=a.atttypid
        WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=ANY($2::text[])
    UNION ALL SELECT t.typname::text,'type',NULL,NULL
    FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=$1 AND t.typname=ANY($3::text[])
      AND t.typrelid=0 AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_type e WHERE e.oid=t.typelem AND e.typarray=t.oid)`,
    [db.schema, all, names]);
  return new Map((rows as DatabaseObject[]).map((row) => [row.name, row]));
}

function taken(db: Database, { kind, name }: DatabaseObject, reason = "that Beavory did not create"): never {
  fail(INVALID_CONFIGURATION, `The PostgreSQL schema "${db.schema}" already has a ${KIND_NAME[kind] ?? "relation"} "${name}" ${reason}; set the namespace option to give Beavory's tables other names, or the schema option to give them a schema of their own`);
}

/**
 * The schema can be the application's, so a name can be taken. One transaction creates all `tables`, so they are Beavory's
 * only when every one exists with its columns; a single table that looks right can be the application's.
 */
function assertNames(db: Database, objects: Map<string, DatabaseObject>, tables: readonly Table[]): void {
  for (const { name: plain, columns, indexes = [] } of tables) {
    const name = db.prefix + plain, object = objects.get(name);
    if (object && !(object.kind === TABLE_KIND && object.columns?.join() === columns.map(catalogColumn).join())) taken(db, object);
    for (const index of indexes) {
      const existing = objects.get(`${name}_${index.name}`);
      if (existing && !(existing.kind === INDEX_KIND && existing.indexed === name)) taken(db, existing);
    }
  }
  const present = tables.flatMap(({ name }) => objects.get(db.prefix + name) ?? []);
  const missing = tables.find(({ name }) => !objects.has(db.prefix + name));
  if (present[0] && missing) taken(db, present[0], `without "${db.prefix}${missing.name}", which Beavory creates with it`);
}

/** A column's name and type as the catalog has them, without the schema of an extension's type. */
function catalogColumn(column: string): string {
  const [, name, type] = /^(\w+) (?:"(?:[^"]|"")*"\.)?(\w+)/.exec(column)!;
  return `${name} ${CATALOG_TYPE[type!.toLowerCase()] ?? type!.toLowerCase()}`;
}

function stateTables({ table }: Database): Table[] {
  const versioned = (name: string, indexes: Table["indexes"] = []): Table => ({
    name,
    columns: [
      `thread_id TEXT NOT NULL REFERENCES ${table("threads")}(id) DEFERRABLE INITIALLY DEFERRED`, `id TEXT COLLATE "C" NOT NULL`,
      "from_revision INTEGER NOT NULL", "to_revision INTEGER", "position INTEGER",
      "stream_id TEXT", "turn_id TEXT", "status TEXT", `sort_date TEXT COLLATE "C" NOT NULL`, "body JSONB NOT NULL",
    ],
    constraints: ["PRIMARY KEY(thread_id,id,from_revision)", "CHECK(to_revision IS NULL OR to_revision>from_revision)"],
    indexes: [
      { name: "current", unique: true, on: "(thread_id,id) WHERE to_revision IS NULL" },
      { name: "page", on: "(thread_id,sort_date,id,from_revision)" },
      { name: "stream", on: "(thread_id,stream_id,sort_date,id)" },
      { name: "turn", on: "(thread_id,turn_id,sort_date,id)" },
      ...indexes,
    ],
  });
  return [
    { name: "schema_metadata", columns: ["id TEXT PRIMARY KEY CHECK(id='postgresql')", "version INTEGER NOT NULL"] },
    {
      name: "threads",
      columns: ["id TEXT PRIMARY KEY", "body JSONB NOT NULL", `created_at TEXT COLLATE "C" NOT NULL`, "deleted BOOLEAN NOT NULL"],
      indexes: [
        { name: "page", on: `(deleted,created_at,id COLLATE "C")` },
        { name: "parent", on: "((body->>'parentThreadId'))" },
        { name: "source", on: "((body->>'sourceCheckpointId'))" },
        { name: "scope", on: " USING GIN ((body->'scope'))" },
      ],
    },
    {
      name: "checkpoints",
      columns: [
        `id TEXT COLLATE "C" PRIMARY KEY`, `thread_id TEXT NOT NULL REFERENCES ${table("threads")}(id) DEFERRABLE INITIALLY DEFERRED`,
        "revision INTEGER NOT NULL", `created_at TEXT COLLATE "C" NOT NULL`, "cause TEXT NOT NULL", "message_count INTEGER NOT NULL",
        "open_tool_calls BOOLEAN NOT NULL", "body JSONB NOT NULL",
      ],
      constraints: ["UNIQUE(thread_id,revision)"],
      indexes: [{ name: "page", on: "(thread_id,created_at,id)" }],
    },
    {
      name: "commits",
      columns: ["id TEXT PRIMARY KEY", `thread_id TEXT NOT NULL REFERENCES ${table("threads")}(id)`, "body JSONB NOT NULL", "fingerprint TEXT NOT NULL"],
      indexes: [{ name: "thread", on: "(thread_id)" }],
    },
    { name: "leases", columns: ["thread_id TEXT PRIMARY KEY", "owner_token TEXT NOT NULL", "fencing_token BIGINT NOT NULL", "expires_at TIMESTAMPTZ NOT NULL"] },
    { name: "owned_states", columns: ["owner_key TEXT PRIMARY KEY", "revision INTEGER NOT NULL", "body JSONB NOT NULL"] },
    {
      name: "records",
      columns: [`namespace TEXT COLLATE "C" NOT NULL`, `id TEXT COLLATE "C" NOT NULL`, `created_at TEXT COLLATE "C" NOT NULL`, "body JSONB NOT NULL"],
      constraints: ["PRIMARY KEY(namespace,id)"],
      indexes: [{ name: "page", on: "(namespace,created_at,id)" }, { name: "scope", on: " USING GIN ((body->'scope'))" }],
    },
    {
      name: "sessions",
      columns: [
        "id TEXT PRIMARY KEY", "agent_id TEXT NOT NULL", `selected_thread_id TEXT REFERENCES ${table("threads")}(id)`,
        "revision INTEGER NOT NULL", `created_at TEXT COLLATE "C" NOT NULL`, "updated_at TEXT NOT NULL", "body JSONB NOT NULL",
      ],
      indexes: [
        { name: "page", on: `(agent_id,created_at,id COLLATE "C")` },
        { name: "thread", on: "(selected_thread_id)" },
        { name: "scope", on: " USING GIN ((body->'scope'))" },
      ],
    },
    versioned(MESSAGES, [
      { name: "history", on: "(thread_id,position,from_revision)" },
      // Closing the messages after the kept ones must not read those closed before.
      { name: "position", on: "(thread_id,position) WHERE to_revision IS NULL" },
    ]),
    // executions.get(kind, id) without a Thread looks records up by ID alone.
    ...recordTables.map((name) => versioned(name, [
      { name: "id", on: "(id) WHERE to_revision IS NULL" },
      // executions.listStreams reads one Agent's executions across Threads.
      ...(name === "streams" ? [
        { name: "agent", on: "((body->>'agentId'),sort_date,id) WHERE to_revision IS NULL" },
        { name: "agent_status", on: "((body->>'agentId'),status,sort_date,id) WHERE to_revision IS NULL" },
      ] : []),
    ])),
  ];
}

export const GRAPH_TABLE = { RUNS: "graph_runs", STEPS: "graph_steps", AGENTS: "graph_agents" } as const;

/** Graph run tables; created on demand by the graph store, so state-only applications never get them. */
export async function initializeGraphSchema(db: Database): Promise<void> {
  const tables: Table[] = [
    {
      name: GRAPH_TABLE.RUNS,
      columns: [
        `graph_id TEXT COLLATE "C" NOT NULL`, `run_id TEXT COLLATE "C" NOT NULL`, "status TEXT NOT NULL", "version INTEGER NOT NULL",
        `created_at TEXT COLLATE "C" NOT NULL`, "body JSONB NOT NULL",
      ],
      constraints: ["PRIMARY KEY(graph_id,run_id)"],
      indexes: [
        { name: "page", on: "(graph_id,created_at,run_id)" },
        { name: "status", on: "(graph_id,status,created_at,run_id)" },
        { name: "scope", on: " USING GIN ((body->'scope'))" },
      ],
    },
    {
      name: GRAPH_TABLE.STEPS,
      columns: [`graph_id TEXT COLLATE "C" NOT NULL`, `run_id TEXT COLLATE "C" NOT NULL`, "step_index INTEGER NOT NULL", "body JSONB NOT NULL"],
      constraints: ["PRIMARY KEY(graph_id,run_id,step_index)"],
    },
    {
      name: GRAPH_TABLE.AGENTS,
      columns: [
        `graph_id TEXT COLLATE "C" NOT NULL`, `run_id TEXT COLLATE "C" NOT NULL`, "step_index INTEGER NOT NULL",
        `started_at TEXT COLLATE "C" NOT NULL`, `id TEXT COLLATE "C" NOT NULL`, "body JSONB NOT NULL",
      ],
      constraints: ["PRIMARY KEY(graph_id,run_id,step_index,id)"],
    },
  ];
  await openTables(db, tables);
}

export const EVAL_TABLE = { DATASETS: "eval_datasets", CASES: "eval_cases", EXPERIMENTS: "eval_experiments", RESULTS: "eval_results", MONITORS: "eval_monitors", RUN_SCORES: "eval_run_scores" } as const;

/** Evaluation tables; created on demand by the eval store, so other applications never get them. */
export async function initializeEvalSchema(db: Database): Promise<void> {
  await openTables(db, [
    {
      name: EVAL_TABLE.DATASETS,
      columns: [`id TEXT COLLATE "C" PRIMARY KEY`, `agent_id TEXT COLLATE "C" NOT NULL`, `created_at TEXT COLLATE "C" NOT NULL`, "scope JSONB NOT NULL", "body JSONB NOT NULL"],
      indexes: [{ name: "page", on: "(created_at,id)" }, { name: "agent", on: "(agent_id,created_at,id)" }, { name: "scope", on: " USING GIN (scope)" }],
    },
    {
      name: EVAL_TABLE.CASES,
      columns: [`id TEXT COLLATE "C" PRIMARY KEY`, `dataset_id TEXT COLLATE "C" NOT NULL`, `created_at TEXT COLLATE "C" NOT NULL`, "scope JSONB NOT NULL", "body JSONB NOT NULL"],
      indexes: [{ name: "page", on: "(dataset_id,created_at,id)" }],
    },
    {
      name: EVAL_TABLE.EXPERIMENTS,
      columns: [`id TEXT COLLATE "C" PRIMARY KEY`, `dataset_id TEXT COLLATE "C" NOT NULL`, `created_at TEXT COLLATE "C" NOT NULL`, "scope JSONB NOT NULL", "body JSONB NOT NULL", "state JSONB NOT NULL"],
      indexes: [{ name: "page", on: "(dataset_id,created_at,id)" }],
    },
    {
      name: EVAL_TABLE.RESULTS,
      columns: [`id TEXT COLLATE "C" PRIMARY KEY`, `experiment_id TEXT COLLATE "C" NOT NULL`, "status TEXT NOT NULL", `created_at TEXT COLLATE "C" NOT NULL`, "scope JSONB NOT NULL", "body JSONB NOT NULL", "replay JSONB"],
      indexes: [{ name: "page", on: "(experiment_id,created_at,id)" }, { name: "status", on: "(experiment_id,status,created_at,id)" }],
    },
    {
      name: EVAL_TABLE.MONITORS,
      columns: [`id TEXT COLLATE "C" PRIMARY KEY`, "body JSONB NOT NULL"],
    },
    {
      // `created_at` is when the run started; `scorer` and `passed` are empty for null.
      name: EVAL_TABLE.RUN_SCORES,
      columns: [
        `id TEXT COLLATE "C" PRIMARY KEY`, `agent_id TEXT COLLATE "C" NOT NULL`, `stream_id TEXT COLLATE "C" NOT NULL`, `scorer TEXT COLLATE "C" NOT NULL`, "passed TEXT NOT NULL",
        `created_at TEXT COLLATE "C" NOT NULL`, "scope JSONB NOT NULL", "body JSONB NOT NULL",
      ],
      indexes: [{ name: "page", on: "(agent_id,created_at,id)" }, { name: "passed", on: "(agent_id,passed,created_at,id)" }, { name: "stream", on: "(stream_id)" }],
    },
  ]);
}

/** Opens tables that one transaction creates together. */
async function openTables(db: Database, tables: readonly Table[]): Promise<void> {
  await openStorage(db, async (client) => {
    const objects = await readObjects(client, db, tables);
    assertNames(db, objects, tables);
    return objects.size ? missingIndexes(db, tables, objects) : [(client) => createTables(client, db, tables)];
  });
}

export function quote(value: string): string { return '"' + value.replaceAll('"', '""') + '"'; }

/** One vector collection: its name, its data table, and the quoted schema of the vector extension. */
export interface VectorCollection { collection: string; table: string; vectorSchema: string }

const VECTOR_COLLECTIONS = "vector_collections";
const VECTOR_INDEX = { NATIVE: "native", COSINE: "cos", BM25: "bm25" } as const;
const collectionsTable: Table = {
  name: VECTOR_COLLECTIONS,
  columns: ["name TEXT PRIMARY KEY", "model JSONB NOT NULL", "dimensions INTEGER CHECK(dimensions>0)"],
};
const dataTable = ({ table, vectorSchema }: VectorCollection): Table => ({
  name: table,
  columns: [
    "sequence BIGSERIAL PRIMARY KEY", "id TEXT NOT NULL UNIQUE", "created_at TEXT NOT NULL", "content JSONB NOT NULL", "vector JSONB NOT NULL",
    `embedding ${vectorSchema}.vector NOT NULL`, "search_text TEXT GENERATED ALWAYS AS (content->>'text') STORED",
  ],
  indexes: [
    { name: VECTOR_INDEX.NATIVE, on: " USING gin (to_tsvector('simple'::regconfig,search_text))" },
    { name: VECTOR_INDEX.COSINE },
    { name: VECTOR_INDEX.BM25 },
  ],
});

/**
 * Opens the collections table and one collection's data table for the embedding model, and returns the quoted schema of the
 * vector extension.
 */
export async function initializeVectorSchema(db: Database, { collection, table }: Omit<VectorCollection, "vectorSchema">, model: ModelRef): Promise<string> {
  let vectorSchema = "";
  await openStorage(db, async (client) => {
    const extension = await client.query("SELECT n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='vector'");
    if (!extension.rows.length) fail(INVALID_CONFIGURATION, "PostgreSQL vector store requires the vector extension");
    vectorSchema = quote(extension.rows[0].schema);
    const data = dataTable({ collection, table, vectorSchema }), objects = await readObjects(client, db, [collectionsTable, data]);
    assertNames(db, objects, [collectionsTable]);
    assertNames(db, objects, [data]);
    const collections = objects.get(db.prefix + VECTOR_COLLECTIONS), existing = objects.get(db.prefix + data.name);
    const saved = collections && (await client.query(`SELECT model FROM ${db.table(VECTOR_COLLECTIONS)} WHERE name=$1`, [collection])).rows[0];
    // One step creates a collection's row and its table, so one without the other is not Beavory's.
    if (existing && !saved) taken(db, existing, `without its row in "${db.prefix}${VECTOR_COLLECTIONS}", which Beavory adds with it`);
    if (saved && !existing) taken(db, collections!, `with this collection but without "${db.prefix}${data.name}", which Beavory creates with it`);
    if (saved && canonicalJson(saved.model) !== canonicalJson(model)) fail(INVALID_CONFIGURATION, "Existing collection has a different embedding model");
    if (existing) return missingIndexes(db, [collectionsTable, data], objects);
    return [async (client) => {
      await createTables(client, db, collections ? [data] : [collectionsTable, data]);
      await client.query(`INSERT INTO ${db.table(VECTOR_COLLECTIONS)}(name,model) VALUES($1,$2::jsonb)`, [collection, canonicalJson(model)]);
    }];
  });
  return vectorSchema;
}

/** Fixes the embedding column to the first insert's dimensions and adds the cosine HNSW index. */
export async function createVectorIndex(client: PoolClient, db: Database, vectors: VectorCollection, dimensions: number): Promise<void> {
  const table = db.table(vectors.table), data = dataTable(vectors);
  assertNames(db, await readObjects(client, db, [data]), [data]);
  await client.query(`ALTER TABLE ${table} ALTER COLUMN embedding TYPE ${vectors.vectorSchema}.vector(${dimensions})`);
  await client.query(`CREATE INDEX "${db.prefix}${vectors.table}_${VECTOR_INDEX.COSINE}" ON ${table} USING hnsw (embedding ${vectors.vectorSchema}.vector_cosine_ops)`);
}

/** The pg_search BM25 index for searchBM25, unless the collection has it. */
export async function createTextIndex(client: PoolClient, db: Database, vectors: VectorCollection): Promise<void> {
  const data = dataTable(vectors), name = `${db.prefix}${vectors.table}_${VECTOR_INDEX.BM25}`, objects = await readObjects(client, db, [data]);
  assertNames(db, objects, [data]);
  if (!objects.has(name)) await client.query(`CREATE INDEX "${name}" ON ${db.table(vectors.table)}
        USING bm25 (sequence,search_text) WITH (key_field='sequence')`);
}
