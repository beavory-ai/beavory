import { storageTransaction } from "./transaction.js";
import { fail } from "@tessar/core";
import type { PoolClient } from "pg";
import type { Database } from "./database.js";
export const recordTables = [
  "streams",
  "turns",
  "model_attempts",
  "tool_executions",
  "interrupts",
] as const;

export async function initializeSchema(db: Database): Promise<void> {
  const { table, schema } = db;
  await storageTransaction(db,
    async (client) => {
      // Reject future versions before touching application tables or indexes.
      const metadata = await client.query(
        "SELECT to_regclass($1) AS relation",
        [table("schema_metadata")],
      );
      if (metadata.rows[0].relation) {
        const { rows } = await client.query(
          `SELECT id,version FROM ${table("schema_metadata")}`,
        );
        if (
          rows.length !== 1 ||
          rows[0].id !== "postgresql" ||
          rows[0].version !== 1
        )
          fail("InvalidConfiguration", "Unsupported PostgreSQL schema version");
      }
      await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await client.query(`
    CREATE TABLE IF NOT EXISTS ${table("threads")}(id TEXT PRIMARY KEY,body JSONB NOT NULL,created_at TEXT COLLATE "C" NOT NULL,deleted BOOLEAN NOT NULL);
    CREATE TABLE IF NOT EXISTS ${table("checkpoints")}(id TEXT COLLATE "C" PRIMARY KEY,thread_id TEXT NOT NULL REFERENCES ${table("threads")}(id) DEFERRABLE INITIALLY DEFERRED,revision INTEGER NOT NULL,created_at TEXT COLLATE "C" NOT NULL,cause TEXT NOT NULL,message_count INTEGER NOT NULL,forkable BOOLEAN NOT NULL,unsafe_reason TEXT,body JSONB NOT NULL,UNIQUE(thread_id,revision));
    CREATE INDEX IF NOT EXISTS tessar_checkpoints_page ON ${table("checkpoints")}(thread_id,created_at,id);
    CREATE INDEX IF NOT EXISTS tessar_threads_page ON ${table("threads")}(deleted,created_at,id COLLATE "C");
    CREATE INDEX IF NOT EXISTS tessar_threads_parent ON ${table("threads")}((body->>'parentThreadId'));
    CREATE INDEX IF NOT EXISTS tessar_threads_source ON ${table("threads")}((body->>'sourceCheckpointId'));
    CREATE INDEX IF NOT EXISTS tessar_threads_scope ON ${table("threads")} USING GIN ((body->'scope'));
    CREATE TABLE IF NOT EXISTS ${table("staging")}(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,body JSONB NOT NULL,fingerprint TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS tessar_staging_thread ON ${table("staging")}(thread_id);
    CREATE TABLE IF NOT EXISTS ${table("commits")}(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL REFERENCES ${table("threads")}(id),body JSONB NOT NULL,fingerprint TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS tessar_commits_thread ON ${table("commits")}(thread_id);
    CREATE TABLE IF NOT EXISTS ${table("leases")}(thread_id TEXT PRIMARY KEY,owner_token TEXT NOT NULL,fencing_token BIGINT NOT NULL,expires_at TIMESTAMPTZ NOT NULL);
    CREATE TABLE IF NOT EXISTS ${table("owned_states")}(owner_key TEXT PRIMARY KEY,revision INTEGER NOT NULL,body JSONB NOT NULL);
    CREATE TABLE IF NOT EXISTS ${table("records")}(namespace TEXT COLLATE "C" NOT NULL,id TEXT COLLATE "C" NOT NULL,created_at TEXT COLLATE "C" NOT NULL,body JSONB NOT NULL,PRIMARY KEY(namespace,id));
    CREATE INDEX IF NOT EXISTS tessar_records_page ON ${table("records")}(namespace,created_at,id);
    CREATE INDEX IF NOT EXISTS tessar_records_scope ON ${table("records")} USING GIN ((body->'scope'));
    CREATE TABLE IF NOT EXISTS ${table("sessions")}(id TEXT PRIMARY KEY,agent_id TEXT NOT NULL,selected_thread_id TEXT REFERENCES ${table("threads")}(id),revision INTEGER NOT NULL,created_at TEXT COLLATE "C" NOT NULL,updated_at TEXT NOT NULL,body JSONB NOT NULL);
    CREATE INDEX IF NOT EXISTS tessar_sessions_page ON ${table("sessions")}(agent_id,created_at,id COLLATE "C");
    CREATE INDEX IF NOT EXISTS tessar_sessions_thread ON ${table("sessions")}(selected_thread_id);
    CREATE INDEX IF NOT EXISTS tessar_sessions_scope ON ${table("sessions")} USING GIN ((body->'scope'));
  `);
      for (const name of ["messages", ...recordTables])
        await client.query(`
    CREATE TABLE IF NOT EXISTS ${table(name)}(thread_id TEXT NOT NULL REFERENCES ${table("threads")}(id) DEFERRABLE INITIALLY DEFERRED,id TEXT COLLATE "C" NOT NULL,from_revision INTEGER NOT NULL,to_revision INTEGER,position INTEGER,stream_id TEXT,turn_id TEXT,status TEXT,sort_date TEXT COLLATE "C" NOT NULL,body JSONB NOT NULL,PRIMARY KEY(thread_id,id,from_revision),CHECK(to_revision IS NULL OR to_revision>from_revision));
    CREATE UNIQUE INDEX IF NOT EXISTS tessar_${name}_current ON ${table(name)}(thread_id,id) WHERE to_revision IS NULL;
    CREATE INDEX IF NOT EXISTS tessar_${name}_page ON ${table(name)}(thread_id,sort_date,id,from_revision);
    CREATE INDEX IF NOT EXISTS tessar_${name}_stream ON ${table(name)}(thread_id,stream_id,sort_date,id);
    CREATE INDEX IF NOT EXISTS tessar_${name}_turn ON ${table(name)}(thread_id,turn_id,sort_date,id);
  `);
      // executions.get(kind, id) without a Thread looks records up by ID alone.
      for (const name of recordTables)
        await client.query(
          `CREATE INDEX IF NOT EXISTS tessar_${name}_id ON ${table(name)}(id) WHERE to_revision IS NULL`,
        );
      await client.query(
        `CREATE INDEX IF NOT EXISTS tessar_messages_history ON ${table("messages")}(thread_id,position,from_revision)`,
      );
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${table("schema_metadata")}(id TEXT PRIMARY KEY CHECK(id='postgresql'),version INTEGER NOT NULL)`,
      );
      await client.query(
        `INSERT INTO ${table("schema_metadata")}(id,version) VALUES('postgresql',1) ON CONFLICT(id) DO NOTHING`,
      );
    },
    ["initialize"],
  );
}

export const GRAPH_TABLE = { RUNS: "graph_runs", STEPS: "graph_steps" } as const;

/** Graph run tables; created on demand by the graph store, so state-only applications never get them. */
export async function initializeGraphSchema(db: Database): Promise<void> {
  const { table, schema } = db;
  const runs = table(GRAPH_TABLE.RUNS), steps = table(GRAPH_TABLE.STEPS);
  // Same lock as initializeSchema: both create the PostgreSQL schema.
  await storageTransaction(db, async (client) => {
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await client.query(`
    CREATE TABLE IF NOT EXISTS ${runs}(graph_id TEXT COLLATE "C" NOT NULL,run_id TEXT COLLATE "C" NOT NULL,status TEXT NOT NULL,version INTEGER NOT NULL,created_at TEXT COLLATE "C" NOT NULL,body JSONB NOT NULL,PRIMARY KEY(graph_id,run_id));
    CREATE INDEX IF NOT EXISTS tessar_${GRAPH_TABLE.RUNS}_page ON ${runs}(graph_id,created_at,run_id);
    CREATE INDEX IF NOT EXISTS tessar_${GRAPH_TABLE.RUNS}_status ON ${runs}(graph_id,status,created_at,run_id);
    CREATE INDEX IF NOT EXISTS tessar_${GRAPH_TABLE.RUNS}_scope ON ${runs} USING GIN ((body->'scope'));
    CREATE TABLE IF NOT EXISTS ${steps}(graph_id TEXT COLLATE "C" NOT NULL,run_id TEXT COLLATE "C" NOT NULL,step_index INTEGER NOT NULL,body JSONB NOT NULL,PRIMARY KEY(graph_id,run_id,step_index));
  `);
  }, ["initialize"]);
}

export function quote(value: string): string { return '"' + value.replaceAll('"', '""') + '"'; }

/** SQL names of one vector collection. `name` is the unquoted index name prefix; the others are quoted identifiers. */
export interface VectorNames {
  schema: string;
  collections: string;
  table: string;
  name: string;
  /** Schema of the vector extension. */
  vectorSchema: string;
}

/** The collections table and one collection's data table; the vector store runs it inside its schema transaction. */
export async function initializeVectorSchema(client: PoolClient, names: VectorNames): Promise<void> {
  await client.query(`CREATE SCHEMA IF NOT EXISTS ${names.schema}`);
  await client.query(`CREATE TABLE IF NOT EXISTS ${names.collections} (name text PRIMARY KEY,model jsonb NOT NULL,dimensions integer CHECK(dimensions>0))`);
  await client.query(`CREATE TABLE IF NOT EXISTS ${names.table} (
          sequence bigserial PRIMARY KEY,id text NOT NULL UNIQUE,created_at text NOT NULL,
          content jsonb NOT NULL,vector jsonb NOT NULL,embedding ${names.vectorSchema}.vector NOT NULL,
          search_text text GENERATED ALWAYS AS (content->>'text') STORED)`);
  await client.query(`CREATE INDEX IF NOT EXISTS ${quote(names.name + "_native")} ON ${names.table}
          USING gin (to_tsvector('simple'::regconfig,search_text))`);
}

/** Fixes the embedding column to the first insert's dimensions and adds the cosine HNSW index. */
export async function createVectorIndex(client: PoolClient, names: VectorNames, dimensions: number): Promise<void> {
  await client.query(`ALTER TABLE ${names.table} ALTER COLUMN embedding TYPE ${names.vectorSchema}.vector(${dimensions})`);
  await client.query(`CREATE INDEX ${quote(names.name + "_cos")} ON ${names.table} USING hnsw (embedding ${names.vectorSchema}.vector_cosine_ops)`);
}

/** The pg_search BM25 index for searchText. */
export async function createTextIndex(client: PoolClient, names: VectorNames): Promise<void> {
  await client.query(`CREATE INDEX IF NOT EXISTS ${quote(names.name + "_bm25")} ON ${names.table}
        USING bm25 (sequence,search_text) WITH (key_field='sequence')`);
}
