import type { Database } from "./database.js";
import { transaction } from "./transaction.js";
import { fail } from "@beavory/core";
import { recordTables } from "./versions.js";
export { recordTables };

const INVALID_CONFIGURATION = "InvalidConfiguration";
const SCHEMA_VERSION = 1;
// What libSQL and FTS5 create beside a vector index and a text table.
const VECTOR_INDEX_SUFFIXES = ["_shadow", "_shadow_idx"] as const;
const TEXT_TABLE_SUFFIXES = ["_data", "_idx", "_content", "_docsize", "_config"] as const;
const TEXT_TABLE = /^CREATE VIRTUAL TABLE .* USING fts5\(text\)$/s;

interface Table {
  name: string;
  /** Each starts with the column's name and type: they decide whether an existing table is Beavory's. */
  columns: readonly string[];
  constraints?: readonly string[];
  /** Named `<table>_<name>`. */
  indexes?: readonly { name: string; unique?: true; on: string }[];
}

export async function initializeSchema(db: Database): Promise<void> {
  transaction(db, () => {
    createTables(db, stateTables(db.prefix));
    const saved = db.prepare(`SELECT version FROM ${db.prefix}schema WHERE id=1`).get() as { version: number } | undefined;
    if (saved && saved.version !== SCHEMA_VERSION)
      fail(INVALID_CONFIGURATION, `Unsupported libSQL schema version in table "${db.prefix}schema"; if the table is not Beavory's, set the namespace option`);
    db.prepare(`INSERT INTO ${db.prefix}schema(id,version) VALUES(1,?) ON CONFLICT(id) DO NOTHING`).run(SCHEMA_VERSION);
  });
}

/** Creates what is missing, once every name is known to be free or already Beavory's. Runs inside the opening transaction. */
function createTables(db: Database, tables: readonly Table[]): void {
  assertNames(db, tables);
  for (const { name, columns, constraints = [], indexes = [] } of tables) {
    const table = db.prefix + name;
    db.exec(`CREATE TABLE IF NOT EXISTS ${table}(${[...columns, ...constraints].join(",")})`);
    for (const index of indexes)
      db.exec(`CREATE ${index.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${table}_${index.name} ON ${table}${index.on}`);
  }
}

interface DatabaseObject { key: string; type: string; name: string; tbl_name: string; sql: string }

/**
 * The tables, views and indexes under the lower-case `names`: they share one case-insensitive name space. A temporary table
 * comes last, because it hides a stored one of the same name.
 */
function readObjects(db: Database, names: readonly string[]): Map<string, DatabaseObject> {
  const rows = db.prepare(`SELECT lower(name) AS key,type,name,tbl_name,sql FROM sqlite_master
    WHERE type IN ('table','view','index') AND name COLLATE NOCASE IN (SELECT value FROM json_each(?))
    UNION ALL SELECT lower(name),'temporary '||type,name,tbl_name,sql FROM sqlite_temp_master
    WHERE type IN ('table','view') AND name COLLATE NOCASE IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(names), JSON.stringify(names)) as DatabaseObject[];
  return new Map(rows.map((row) => [row.key, row]));
}

function taken({ type, name }: DatabaseObject, reason = "that Beavory did not create"): never {
  fail(INVALID_CONFIGURATION, `The database already has a ${type} "${name}" ${reason}; set the namespace option to give Beavory's tables other names`);
}

const isIndexOn = (object: DatabaseObject | undefined, table: string) =>
  object?.type === "index" && object.tbl_name.toLowerCase() === table;

/**
 * The database is the application's, so a name can be taken. One transaction creates all `tables`, so they are Beavory's
 * only when every one exists with its columns; a single table that looks right can be the application's.
 */
function assertNames(db: Database, tables: readonly Table[]): void {
  const objects = readObjects(db, tables.flatMap(({ name, indexes = [] }) =>
    [db.prefix + name, ...indexes.map((index) => `${db.prefix}${name}_${index.name}`)]));
  for (const { name, columns, indexes = [] } of tables) {
    const table = db.prefix + name, object = objects.get(table);
    if (object && !(object.type === "table" && readColumns(db, table).join() === columns.map((column) => column.split(" ", 2).join(" ")).join()))
      taken(object);
    for (const { name } of indexes) {
      const index = objects.get(`${table}_${name}`);
      if (index && !isIndexOn(index, table)) taken(index);
    }
  }
  const present = tables.flatMap(({ name }) => objects.get(db.prefix + name) ?? []);
  const missing = tables.find(({ name }) => !objects.has(db.prefix + name));
  if (present[0] && missing) taken(present[0], `without "${db.prefix}${missing.name}", which Beavory creates with it`);
}

/** Each column's name and type, generated and hidden ones included. */
function readColumns(db: Database, table: string): string[] {
  return (db.prepare("SELECT name,type FROM pragma_table_xinfo(?)").all(table) as { name: string; type: string }[])
    .map(({ name, type }) => `${name} ${type}`);
}

function stateTables(prefix: string): Table[] {
  const versioned = (name: string, indexes: Table["indexes"] = []): Table => ({
    name,
    columns: [
      `thread_id TEXT NOT NULL REFERENCES ${prefix}threads(id) DEFERRABLE INITIALLY DEFERRED`, "id TEXT NOT NULL",
      "from_revision INTEGER NOT NULL", "to_revision INTEGER", "position INTEGER",
      "stream_id TEXT", "turn_id TEXT", "status TEXT", "sort_date TEXT NOT NULL", "body TEXT NOT NULL",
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
    { name: "schema", columns: ["id INTEGER PRIMARY KEY CHECK(id=1)", "version INTEGER NOT NULL"] },
    {
      name: "threads",
      columns: ["id TEXT PRIMARY KEY", "agent_id TEXT", "body TEXT NOT NULL", "created_at TEXT NOT NULL", "deleted INTEGER NOT NULL"],
      indexes: [
        { name: "page", on: "(agent_id,deleted,created_at,id)" },
        { name: "parent", on: "(json_extract(body,'$.parentThreadId'))" },
        { name: "source", on: "(json_extract(body,'$.sourceCheckpointId'))" },
      ],
    },
    {
      name: "checkpoints",
      columns: [
        "id TEXT PRIMARY KEY", `thread_id TEXT NOT NULL REFERENCES ${prefix}threads(id) DEFERRABLE INITIALLY DEFERRED`,
        "revision INTEGER NOT NULL", "created_at TEXT NOT NULL", "cause TEXT NOT NULL", "message_count INTEGER NOT NULL",
        "open_tool_calls INTEGER NOT NULL", "body TEXT NOT NULL",
      ],
      constraints: ["UNIQUE(thread_id,revision)"],
      indexes: [{ name: "page", on: "(thread_id,created_at,id)" }],
    },
    {
      name: "commits",
      columns: ["id TEXT PRIMARY KEY", "body TEXT NOT NULL", "fingerprint TEXT NOT NULL", `thread_id TEXT NOT NULL REFERENCES ${prefix}threads(id)`],
      indexes: [{ name: "thread", on: "(thread_id)" }],
    },
    { name: "leases", columns: ["thread_id TEXT PRIMARY KEY", "owner_token TEXT NOT NULL", "fencing_token INTEGER NOT NULL", "expires_at INTEGER NOT NULL"] },
    { name: "owned_states", columns: ["owner_key TEXT PRIMARY KEY", "revision INTEGER NOT NULL", "body TEXT NOT NULL"] },
    {
      name: "records",
      columns: ["namespace TEXT NOT NULL", "id TEXT NOT NULL", "created_at TEXT NOT NULL", "body TEXT NOT NULL"],
      constraints: ["PRIMARY KEY(namespace,id)"],
      indexes: [{ name: "page", on: "(namespace,created_at,id)" }],
    },
    {
      name: "sessions",
      columns: [
        "id TEXT PRIMARY KEY", "agent_id TEXT NOT NULL", `selected_thread_id TEXT REFERENCES ${prefix}threads(id)`,
        "revision INTEGER NOT NULL", "created_at TEXT NOT NULL", "updated_at TEXT NOT NULL", "body TEXT NOT NULL",
      ],
      indexes: [{ name: "page", on: "(agent_id,created_at,id)" }, { name: "thread", on: "(selected_thread_id)" }],
    },
    versioned("messages", [
      { name: "history", on: "(thread_id,position,from_revision)" },
      // Closing the messages after the kept ones must not read those closed before.
      { name: "position", on: "(thread_id,position) WHERE to_revision IS NULL" },
    ]),
    // executions.get(kind, id) without a Thread looks records up by ID alone.
    ...recordTables.map((name) => versioned(name, [
      { name: "id", on: "(id) WHERE to_revision IS NULL" },
      // executions.listStreams reads one Agent's executions across Threads.
      ...(name === "streams" ? [
        { name: "agent", on: "(json_extract(body,'$.agentId'),sort_date,id) WHERE to_revision IS NULL" },
        { name: "agent_status", on: "(json_extract(body,'$.agentId'),status,sort_date,id) WHERE to_revision IS NULL" },
      ] : []),
    ])),
  ];
}

export const GRAPH_TABLE = { RUNS: "graph_runs", STEPS: "graph_steps", AGENTS: "graph_agents" } as const;

/** Graph run tables; created on demand by the graph store, so state-only applications never get them. */
export async function initializeGraphSchema(db: Database): Promise<void> {
  transaction(db, () => createTables(db, [
    {
      name: GRAPH_TABLE.RUNS,
      columns: ["graph_id TEXT NOT NULL", "run_id TEXT NOT NULL", "status TEXT NOT NULL", "version INTEGER NOT NULL", "created_at TEXT NOT NULL", "body TEXT NOT NULL"],
      constraints: ["PRIMARY KEY(graph_id,run_id)"],
      indexes: [{ name: "page", on: "(graph_id,created_at,run_id)" }, { name: "status", on: "(graph_id,status,created_at,run_id)" }],
    },
    {
      name: GRAPH_TABLE.STEPS,
      columns: ["graph_id TEXT NOT NULL", "run_id TEXT NOT NULL", "step_index INTEGER NOT NULL", "body TEXT NOT NULL"],
      constraints: ["PRIMARY KEY(graph_id,run_id,step_index)"],
    },
    {
      name: GRAPH_TABLE.AGENTS,
      columns: ["graph_id TEXT NOT NULL", "run_id TEXT NOT NULL", "step_index INTEGER NOT NULL", "started_at TEXT NOT NULL", "id TEXT NOT NULL", "body TEXT NOT NULL"],
      constraints: ["PRIMARY KEY(graph_id,run_id,step_index,id)"],
    },
  ]));
}

export const EVAL_TABLE = {
  DATASETS: "eval_datasets", CASES: "eval_cases", EXPERIMENTS: "eval_experiments", PROGRESS: "eval_progress", RESULTS: "eval_results",
  MONITORS: "eval_monitors", RUN_SCORES: "eval_run_scores",
} as const;

/** Evaluation tables; created on demand by the eval store, so other applications never get them. */
export async function initializeEvalSchema(db: Database): Promise<void> {
  transaction(db, () => createTables(db, [
    {
      name: EVAL_TABLE.DATASETS,
      columns: ["id TEXT PRIMARY KEY NOT NULL", "agent_id TEXT NOT NULL", "created_at TEXT NOT NULL", "body TEXT NOT NULL"],
      indexes: [{ name: "page", on: "(created_at,id)" }, { name: "agent", on: "(agent_id,created_at,id)" }],
    },
    {
      name: EVAL_TABLE.CASES,
      columns: ["id TEXT PRIMARY KEY NOT NULL", "dataset_id TEXT NOT NULL", "created_at TEXT NOT NULL", "body TEXT NOT NULL"],
      indexes: [{ name: "page", on: "(dataset_id,created_at,id)" }],
    },
    {
      name: EVAL_TABLE.EXPERIMENTS,
      columns: ["id TEXT PRIMARY KEY NOT NULL", "dataset_id TEXT NOT NULL", "created_at TEXT NOT NULL", "body TEXT NOT NULL"],
      indexes: [{ name: "page", on: "(dataset_id,created_at,id)" }],
    },
    // Apart from its experiment: SQLite writes a whole row again for each change.
    {
      name: EVAL_TABLE.PROGRESS,
      columns: ["id TEXT PRIMARY KEY NOT NULL", "body TEXT NOT NULL"],
    },
    {
      name: EVAL_TABLE.RESULTS,
      columns: ["id TEXT PRIMARY KEY NOT NULL", "experiment_id TEXT NOT NULL", "status TEXT NOT NULL", "created_at TEXT NOT NULL", "body TEXT NOT NULL", "replay TEXT"],
      indexes: [{ name: "page", on: "(experiment_id,created_at,id)" }, { name: "status", on: "(experiment_id,status,created_at,id)" }],
    },
    {
      name: EVAL_TABLE.MONITORS,
      columns: ["id TEXT PRIMARY KEY NOT NULL", "body TEXT NOT NULL"],
    },
    {
      // `created_at` is when the run started; `scorer` and `passed` are empty for null.
      name: EVAL_TABLE.RUN_SCORES,
      columns: ["id TEXT PRIMARY KEY NOT NULL", "agent_id TEXT NOT NULL", "stream_id TEXT NOT NULL", "scorer TEXT NOT NULL", "passed TEXT NOT NULL", "created_at TEXT NOT NULL", "body TEXT NOT NULL"],
      indexes: [{ name: "page", on: "(agent_id,created_at,id)" }, { name: "passed", on: "(agent_id,passed,created_at,id)" }, { name: "stream", on: "(stream_id)" }],
    },
  ]));
}

/** Vector tables shared by every collection; the vector store calls it inside its opening transaction. */
export function initializeVectorSchema(db: Database): void {
  createTables(db, [
    { name: "vector_models", columns: ["name TEXT PRIMARY KEY", "model TEXT NOT NULL"] },
    { name: "vector_collections", columns: ["name TEXT PRIMARY KEY", "dimensions INTEGER NOT NULL CHECK(dimensions>0)"] },
    {
      name: "vectors",
      columns: [
        "sequence INTEGER PRIMARY KEY AUTOINCREMENT", `collection TEXT NOT NULL REFERENCES ${db.prefix}vector_collections(name)`,
        "id TEXT NOT NULL UNIQUE", "created_at TEXT NOT NULL", "content TEXT NOT NULL", "vector TEXT NOT NULL",
      ],
      indexes: [{ name: "collection_sequence", on: "(collection,sequence)" }],
    },
  ]);
}

/** Whether the collection's vector table exists, with vectors of any size. It is Beavory's only together with its index. */
export function hasVectorIndex(db: Database, table: string): boolean {
  const index = `${table}_idx`;
  const objects = readObjects(db, [table, index, ...VECTOR_INDEX_SUFFIXES.map((suffix) => index + suffix)]);
  if (objects.get(table)?.type === "table" && isIndexOn(objects.get(index), table)
    && /^record_sequence INTEGER,embedding F32_BLOB\(\d+\)$/.test(readColumns(db, table).join())) return true;
  for (const object of objects.values()) taken(object);
  return false;
}

/** Whether the collection's FTS5 table exists. */
export function hasTextIndex(db: Database, table: string): boolean {
  const objects = readObjects(db, [table, ...TEXT_TABLE_SUFFIXES.map((suffix) => table + suffix)]), text = objects.get(table);
  if (text?.type === "table" && TEXT_TABLE.test(text.sql)) return true;
  for (const object of objects.values()) taken(object);
  return false;
}

/** One collection's `F32_BLOB` table and its cosine index, created once the collection's dimensions are known. */
export function createVectorIndex(db: Database, table: string, dimensions: number): void {
  db.exec(`CREATE TABLE "${table}" (
        record_sequence INTEGER PRIMARY KEY REFERENCES ${db.prefix}vectors(sequence),
        embedding F32_BLOB(${dimensions}) NOT NULL
      );
      CREATE INDEX "${table}_idx" ON "${table}"(libsql_vector_idx(embedding,'metric=cosine'));`);
}

/** One collection's FTS5 table for keyword search. */
export function createTextIndex(db: Database, table: string): void {
  db.exec(`CREATE VIRTUAL TABLE "${table}" USING fts5(text);`);
}
