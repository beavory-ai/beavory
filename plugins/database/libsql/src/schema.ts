import type { Database } from "./database.js";
import { transaction } from "./transaction.js";
import { fail } from "@tessar/core";
import { recordTables } from "./versions.js";
export { recordTables };

const INVALID_CONFIGURATION = "InvalidConfiguration";
const SCHEMA_VERSION = 1;

interface Table {
  name: string;
  /** Each starts with the column's name and type: they decide whether an existing table is Tessar's. */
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
      fail(INVALID_CONFIGURATION, `Unsupported libSQL schema version in table "${db.prefix}schema"; if the table is not Tessar's, set the namespace option`);
    db.prepare(`INSERT INTO ${db.prefix}schema(id,version) VALUES(1,?) ON CONFLICT(id) DO NOTHING`).run(SCHEMA_VERSION);
  });
}

/** Creates what is missing, once every name is known to be free or already Tessar's. Runs inside the opening transaction. */
function createTables(db: Database, tables: readonly Table[]): void {
  assertNames(db, tables);
  for (const { name, columns, constraints = [], indexes = [] } of tables) {
    const table = db.prefix + name;
    db.exec(`CREATE TABLE IF NOT EXISTS ${table}(${[...columns, ...constraints].join(",")})`);
    for (const index of indexes)
      db.exec(`CREATE ${index.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${table}_${index.name} ON ${table}${index.on}`);
  }
}

/**
 * The database is the application's, so a name can be taken. Tables, views and indexes share one case-insensitive name
 * space, and a temporary table hides a stored one of the same name.
 */
function assertNames(db: Database, tables: readonly Table[]): void {
  const objects = new Map((db.prepare(`SELECT type,name,tbl_name FROM sqlite_master WHERE type IN ('table','view','index')
    UNION ALL SELECT 'temporary '||type,name,tbl_name FROM sqlite_temp_master WHERE type IN ('table','view')`)
    .all() as { type: string; name: string; tbl_name: string }[]).map((row) => [row.name.toLowerCase(), row]));
  const check = (name: string, isOurs: (object: { type: string; tbl_name: string }) => boolean) => {
    const object = objects.get(name);
    if (object && !isOurs(object))
      fail(INVALID_CONFIGURATION, `The database already has a ${object.type} "${object.name}" that Tessar did not create; set the namespace option to give Tessar's tables other names`);
  };
  for (const { name, columns, indexes = [] } of tables) {
    const table = db.prefix + name;
    check(table, ({ type }) => type === "table" && hasColumns(db, table, columns));
    for (const index of indexes)
      check(`${table}_${index.name}`, ({ type, tbl_name }) => type === "index" && tbl_name.toLowerCase() === table);
  }
}

function hasColumns(db: Database, table: string, columns: readonly string[]): boolean {
  const found = db.prepare("SELECT name,type FROM pragma_table_xinfo(?)").all(table) as { name: string; type: string }[];
  return found.length === columns.length
    && found.every(({ name, type }, index) => columns[index]!.split(" ", 2).join(" ") === `${name} ${type}`);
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
      columns: ["id TEXT PRIMARY KEY", "body TEXT NOT NULL", "created_at TEXT NOT NULL", "deleted INTEGER NOT NULL"],
      indexes: [
        { name: "page", on: "(deleted,created_at,id)" },
        { name: "parent", on: "(json_extract(body,'$.parentThreadId'))" },
        { name: "source", on: "(json_extract(body,'$.sourceCheckpointId'))" },
      ],
    },
    {
      name: "checkpoints",
      columns: [
        "id TEXT PRIMARY KEY", `thread_id TEXT NOT NULL REFERENCES ${prefix}threads(id) DEFERRABLE INITIALLY DEFERRED`,
        "revision INTEGER NOT NULL", "created_at TEXT NOT NULL", "cause TEXT NOT NULL", "message_count INTEGER NOT NULL",
        "forkable INTEGER NOT NULL", "unsafe_reason TEXT", "body TEXT NOT NULL",
      ],
      constraints: ["UNIQUE(thread_id,revision)"],
      indexes: [{ name: "page", on: "(thread_id,created_at,id)" }],
    },
    {
      name: "staging",
      columns: ["id TEXT PRIMARY KEY", "body TEXT NOT NULL", "fingerprint TEXT NOT NULL"],
      indexes: [{ name: "thread", on: "(json_extract(body,'$.threadId'))" }],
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
    versioned("messages", [{ name: "history", on: "(thread_id,position,from_revision)" }]),
    // executions.get(kind, id) without a Thread looks records up by ID alone.
    ...recordTables.map((name) => versioned(name, [{ name: "id", on: "(id) WHERE to_revision IS NULL" }])),
  ];
}

export const GRAPH_TABLE = { RUNS: "graph_runs", STEPS: "graph_steps" } as const;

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
