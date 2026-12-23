import type { Database } from "./database.js";
import { transaction } from "./transaction.js";
import { fail } from "@tessar/core";
import { recordTables } from "./versions.js";
export { recordTables };
export async function initializeSchema(db: Database): Promise<void> {
  transaction(db, () => createSchema(db));
}

export function createSchema(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${db.prefix}tessar_schema (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL)`);
  const saved = db.prepare(`SELECT version FROM ${db.prefix}tessar_schema WHERE id=1`).get() as { version: number } | undefined;
  if (saved && saved.version !== 1) fail("InvalidConfiguration", "Unsupported libSQL schema version");
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${db.prefix}tessar_threads(id TEXT PRIMARY KEY,body TEXT NOT NULL,created_at TEXT NOT NULL,deleted INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ${db.prefix}tessar_checkpoints(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL REFERENCES ${db.prefix}tessar_threads(id) DEFERRABLE INITIALLY DEFERRED,revision INTEGER NOT NULL,created_at TEXT NOT NULL,cause TEXT NOT NULL,message_count INTEGER NOT NULL,forkable INTEGER NOT NULL,unsafe_reason TEXT,body TEXT NOT NULL,UNIQUE(thread_id,revision));
    CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_checkpoints_page ON ${db.prefix}tessar_checkpoints(thread_id,created_at,id);
    CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_threads_page ON ${db.prefix}tessar_threads(deleted,created_at,id);
    CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_threads_parent ON ${db.prefix}tessar_threads(json_extract(body,'$.parentThreadId'));
    CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_threads_source ON ${db.prefix}tessar_threads(json_extract(body,'$.sourceCheckpointId'));
    CREATE TABLE IF NOT EXISTS ${db.prefix}tessar_staging(id TEXT PRIMARY KEY,body TEXT NOT NULL,fingerprint TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_staging_thread ON ${db.prefix}tessar_staging(json_extract(body,'$.threadId'));
    CREATE TABLE IF NOT EXISTS ${db.prefix}tessar_commits(id TEXT PRIMARY KEY,body TEXT NOT NULL,fingerprint TEXT NOT NULL,thread_id TEXT NOT NULL REFERENCES ${db.prefix}tessar_threads(id));
    CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_commits_thread ON ${db.prefix}tessar_commits(thread_id);
    CREATE TABLE IF NOT EXISTS ${db.prefix}tessar_leases(thread_id TEXT PRIMARY KEY,owner_token TEXT NOT NULL,fencing_token INTEGER NOT NULL,expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ${db.prefix}tessar_owned_states(owner_key TEXT PRIMARY KEY,revision INTEGER NOT NULL,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ${db.prefix}tessar_records(namespace TEXT NOT NULL,id TEXT NOT NULL,created_at TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(namespace,id));
    CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_records_page ON ${db.prefix}tessar_records(namespace,created_at,id);
    CREATE TABLE IF NOT EXISTS ${db.prefix}tessar_sessions(id TEXT PRIMARY KEY,agent_id TEXT NOT NULL,selected_thread_id TEXT REFERENCES ${db.prefix}tessar_threads(id),revision INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_sessions_page ON ${db.prefix}tessar_sessions(agent_id,created_at,id);
    CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_sessions_thread ON ${db.prefix}tessar_sessions(selected_thread_id);
  `);
  for (const table of ["messages", ...recordTables]) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${db.prefix}tessar_${table}(
      thread_id TEXT NOT NULL REFERENCES ${db.prefix}tessar_threads(id) DEFERRABLE INITIALLY DEFERRED,id TEXT NOT NULL,
      from_revision INTEGER NOT NULL,to_revision INTEGER,position INTEGER,stream_id TEXT,turn_id TEXT,status TEXT,sort_date TEXT NOT NULL,body TEXT NOT NULL,
      PRIMARY KEY(thread_id,id,from_revision), CHECK(to_revision IS NULL OR to_revision>from_revision));
      CREATE UNIQUE INDEX IF NOT EXISTS ${db.prefix}tessar_${table}_current ON ${db.prefix}tessar_${table}(thread_id,id) WHERE to_revision IS NULL;
      CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_${table}_page ON ${db.prefix}tessar_${table}(thread_id,sort_date,id,from_revision);
      CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_${table}_stream ON ${db.prefix}tessar_${table}(thread_id,stream_id,sort_date,id);
      CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_${table}_turn ON ${db.prefix}tessar_${table}(thread_id,turn_id,sort_date,id);
    `);
  }
  // executions.get(kind, id) without a Thread looks records up by ID alone.
  for (const table of recordTables)
    db.exec(
      `CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_${table}_id ON ${db.prefix}tessar_${table}(id) WHERE to_revision IS NULL`,
    );
  db.exec(
    `CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_messages_history ON ${db.prefix}tessar_messages(thread_id,position,from_revision)`,
  );
  db.prepare(`INSERT INTO ${db.prefix}tessar_schema(id,version) VALUES(1,1) ON CONFLICT(id) DO NOTHING`).run();
}

export const GRAPH_TABLE = { RUNS: "graph_runs", STEPS: "graph_steps" } as const;

/** Graph run tables; created on demand by the graph store, so state-only applications never get them. */
export async function initializeGraphSchema(db: Database): Promise<void> {
  const runs = `${db.prefix}tessar_${GRAPH_TABLE.RUNS}`, steps = `${db.prefix}tessar_${GRAPH_TABLE.STEPS}`;
  transaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS ${runs}(graph_id TEXT NOT NULL,run_id TEXT NOT NULL,status TEXT NOT NULL,version INTEGER NOT NULL,created_at TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(graph_id,run_id));
    CREATE INDEX IF NOT EXISTS ${runs}_page ON ${runs}(graph_id,created_at,run_id);
    CREATE INDEX IF NOT EXISTS ${runs}_status ON ${runs}(graph_id,status,created_at,run_id);
    CREATE TABLE IF NOT EXISTS ${steps}(graph_id TEXT NOT NULL,run_id TEXT NOT NULL,step_index INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(graph_id,run_id,step_index));
  `));
}

/** Vector tables shared by every collection; the vector store calls it inside its opening transaction. */
export function initializeVectorSchema(db: Database): void {
  db.exec(`
        CREATE TABLE IF NOT EXISTS ${db.prefix}tessar_vector_models (
          name TEXT PRIMARY KEY, model TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ${db.prefix}tessar_vector_collections (
          name TEXT PRIMARY KEY, dimensions INTEGER NOT NULL CHECK(dimensions>0)
        );
        CREATE TABLE IF NOT EXISTS ${db.prefix}tessar_vectors (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          collection TEXT NOT NULL REFERENCES ${db.prefix}tessar_vector_collections(name),
          id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
          content TEXT NOT NULL, vector TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ${db.prefix}tessar_vectors_collection_sequence
          ON ${db.prefix}tessar_vectors(collection,sequence);
      `);
}

/** One collection's `F32_BLOB` table and its cosine index, created once the collection's dimensions are known. */
export function createVectorIndex(db: Database, table: string, dimensions: number): void {
  db.exec(`CREATE TABLE "${table}" (
        record_sequence INTEGER PRIMARY KEY REFERENCES ${db.prefix}tessar_vectors(sequence),
        embedding F32_BLOB(${dimensions}) NOT NULL
      );
      CREATE INDEX "${table}_idx" ON "${table}"(libsql_vector_idx(embedding,'metric=cosine'));`);
}

/** One collection's FTS5 table for keyword search. */
export function createTextIndex(db: Database, table: string): void {
  db.exec(`CREATE VIRTUAL TABLE "${table}" USING fts5(text);`);
}
