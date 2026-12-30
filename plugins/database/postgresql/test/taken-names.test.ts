import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { createPostgresqlBackend } from "../src/backend.js";
import { createPostgresqlEvalStore } from "../src/eval-store.js";
import { createPostgresqlGraphStore } from "../src/graph-store.js";
import { PostgresqlVectorStore } from "../src/vector.js";
import { connectionString, interceptPool, testDatabase } from "./database-fixture.js";

const OPENING_POOLS = 4;
const EMPTY_SCHEMAS = 5;
const embedding = {
  ref: { providerId: "fixture", modelId: "model" },
  embedDocuments: async (input: readonly unknown[]) => input.map(() => [1, 0]),
  embedQuery: async () => [1, 0],
};
const content = { text: "text", format: "text" as const, metadata: {} };
const open = {
  state: (pool: Pool, schema: string): Promise<unknown> => createPostgresqlBackend({ pool, schema }),
  graph: (pool: Pool, schema: string): Promise<unknown> => createPostgresqlGraphStore({ pool, schema }),
  evals: (pool: Pool, schema: string): Promise<unknown> => createPostgresqlEvalStore({ pool, schema }),
  vector: (pool: Pool, schema: string): Promise<unknown> => new PostgresqlVectorStore({ pool, schema, embedding }).info(),
};
type Kind = keyof typeof open;
const COLLECTION = "v_" + createHash("sha256").update("default").digest("hex").slice(0, 40);

const { newPool, newSchema } = testDatabase();
/** An application's schema, holding what `sql` creates. */
async function application(sql: string) {
  const pool = newPool(), schema = newSchema();
  await pool.query(`BEGIN; CREATE SCHEMA "${schema}"; SET LOCAL search_path TO "${schema}",public; ${sql}; COMMIT`);
  return { pool, schema };
}
/** Every relation and type of the schema, with the columns and rows of the tables and views. */
async function contentOf(pool: Pool, schema: string) {
  const { rows } = await pool.query(`SELECT c.oid,c.relname,c.relkind,pg_get_indexdef(c.oid) AS index,
      (SELECT array_agg(attname||' '||atttypid::regtype||' '||attnum ORDER BY attnum) FROM pg_attribute WHERE attrelid=c.oid AND attnum>0) AS columns
    FROM pg_class c WHERE relnamespace=$1::regnamespace ORDER BY relname`, [`"${schema}"`]);
  for (const row of rows)
    if (["r", "v", "m"].includes(row.relkind)) row.rows = (await pool.query(`SELECT * FROM "${schema}"."${row.relname}"`)).rows;
  const types = await pool.query("SELECT typname FROM pg_type WHERE typnamespace=$1::regnamespace ORDER BY typname", [`"${schema}"`]);
  return { relations: rows, types: types.rows };
}

describe.skipIf(!connectionString)("PostgreSQL names taken by the application (requires BEAVORY_TEST_POSTGRES_URL)", () => {
  it.each<[Kind, string, string]>([
    ["state", "sessions", "CREATE TABLE sessions(id integer PRIMARY KEY,username text); INSERT INTO sessions VALUES(1,'kept')"],
    // The right names with another type, and the right columns with one more.
    ["state", "leases", "CREATE TABLE leases(thread_id text,owner_token text,fencing_token integer,expires_at timestamptz)"],
    ["state", "leases", "CREATE TABLE leases(thread_id text,owner_token text,fencing_token bigint,expires_at timestamptz,late timestamptz)"],
    // Exactly Beavory's columns, but without the other tables Beavory creates with them.
    ["state", "schema_metadata", "CREATE TABLE schema_metadata(id text PRIMARY KEY,version integer NOT NULL); INSERT INTO schema_metadata VALUES('postgresql',1)"],
    ["state", "schema_metadata", "CREATE TABLE schema_metadata(id text PRIMARY KEY,version integer NOT NULL); INSERT INTO schema_metadata VALUES('mine',9)"],
    ["graph", "graph_steps", "CREATE TABLE graph_steps(graph_id text,run_id text,step_index integer,body jsonb); INSERT INTO graph_steps VALUES('g','r',0,'{}')"],
    ["state", "messages", "CREATE VIEW messages AS SELECT 1 AS id"],
    ["state", "records", "CREATE MATERIALIZED VIEW records AS SELECT 1 AS id"],
    ["state", "turns", "CREATE SEQUENCE turns"],
    ["state", "streams", "CREATE TABLE streams(id text) PARTITION BY LIST(id)"],
    ["state", "interrupts", "CREATE TYPE interrupts AS (id text)"],
    // A table has a type of its own name, so an enum or a domain is in the way too.
    ["state", "interrupts", "CREATE TYPE interrupts AS ENUM('a')"],
    ["state", "threads", "CREATE TABLE posts(id text); CREATE INDEX threads ON posts(id)"],
    ["state", "threads_page", "CREATE TABLE threads_page(id text)"],
    ["state", "threads_page", "CREATE TABLE posts(id text); CREATE INDEX threads_page ON posts(id)"],
    ["graph", "graph_runs", "CREATE TABLE graph_runs(id integer PRIMARY KEY)"],
    ["graph", "graph_runs_status", "CREATE VIEW graph_runs_status AS SELECT 1 AS id"],
    ["evals", "eval_cases", "CREATE TABLE eval_cases(id integer PRIMARY KEY)"],
    ["evals", "eval_results_page", "CREATE VIEW eval_results_page AS SELECT 1 AS id"],
    ["vector", "vector_collections", "CREATE TABLE vector_collections(id integer PRIMARY KEY)"],
    ["vector", COLLECTION, `CREATE TABLE ${COLLECTION}(id text); INSERT INTO ${COLLECTION} VALUES('kept')`],
    ["vector", COLLECTION, `CREATE TABLE ${COLLECTION}(sequence bigserial,id text,created_at text,content jsonb,vector jsonb,embedding vector,search_text text)`],
    ["vector", COLLECTION + "_native", `CREATE TABLE posts(id text); CREATE INDEX ${COLLECTION}_native ON posts(id)`],
    ["vector", COLLECTION + "_cos", `CREATE TABLE posts(id text); CREATE INDEX ${COLLECTION}_cos ON posts(id)`],
    ["vector", COLLECTION + "_bm25", `CREATE SEQUENCE ${COLLECTION}_bm25`],
  ])("refuses to open %s storage when the application holds %s", async (kind, name, sql) => {
    const { pool, schema } = await application(sql);
    const before = await contentOf(pool, schema);
    const error = await open[kind](pool, schema).then(() => null, (error) => error);
    expect(error).toMatchObject({ name: kind === "vector" ? "BeavoryRagError" : "BeavoryError", code: "InvalidConfiguration" });
    expect(error.message).toContain(`"${name}"`);
    expect(error.message).toContain("schema option");
    expect(await contentOf(pool, schema)).toEqual(before);
    const other = newSchema();
    await open[kind](pool, other);
    await open[kind](pool, other);
  });

  it("opens beside names that differ in case, tables of other names and other schemas", async () => {
    const { pool, schema } = await application(`CREATE TABLE "Sessions"(id integer); INSERT INTO "Sessions" VALUES(7); CREATE TABLE posts(id text)`);
    await application("CREATE TABLE sessions(id integer)");
    for (const kind of ["state", "graph", "evals", "vector"] as const) await open[kind](pool, schema);
    expect((await pool.query(`SELECT id FROM "${schema}"."Sessions"`)).rows).toEqual([{ id: 7 }]);
  });

  it.each([["state", "graph", "evals", "vector"], ["evals", "graph", "vector", "state"], ["vector", "state", "evals", "graph"]] as const)(
    "opens %s, %s, %s and %s storage in one schema, again and again", async (...kinds) => {
      const pool = newPool(), schema = newSchema();
      for (const kind of [...kinds, ...kinds]) await open[kind](pool, schema);
    });

  it.each<[Kind, string, string]>([
    ["state", "records", "DROP TABLE records"],
    ["graph", "graph_steps", "DROP TABLE graph_steps"],
    ["vector", COLLECTION, `DROP TABLE ${COLLECTION}`],
    ["vector", COLLECTION, "DELETE FROM vector_collections"],
  ])("refuses %s storage that lost a part of what Beavory creates together: %s", async (kind, name, sql) => {
    const pool = newPool(), schema = newSchema();
    await open[kind](pool, schema);
    await pool.query(`BEGIN; SET LOCAL search_path TO "${schema}"; ${sql}; COMMIT`);
    const before = await contentOf(pool, schema);
    await expect(open[kind](pool, schema)).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining(`"${name}"`) });
    expect(await contentOf(pool, schema)).toEqual(before);
  });

  it("refuses the first insert when the application took the index name since opening", async () => {
    const pool = newPool(), schema = newSchema();
    const store = new PostgresqlVectorStore({ pool, schema, embedding });
    await store.info();
    await pool.query(`CREATE SEQUENCE "${schema}".${COLLECTION}_cos`);
    const before = await contentOf(pool, schema);
    await expect(store.insert([content])).rejects.toMatchObject({
      name: "BeavoryRagError", code: "InvalidConfiguration", message: expect.stringContaining(`"${COLLECTION}_cos"`),
    });
    expect(await contentOf(pool, schema)).toEqual(before);
  });

  it("lets several pools open state, graph and vector storage in the same empty schemas at once", async () => {
    const opening = Array.from({ length: OPENING_POOLS }, () => newPool());
    for (let index = 0; index < EMPTY_SCHEMAS; index++) {
      const schema = newSchema();
      // Wait for all of them: one still opening after a failure would create the schema again after the cleanup.
      const results = await Promise.allSettled(opening.flatMap((pool) => Object.values(open).map((open) => open(pool, schema))));
      expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
    }
  });

  it("checks the names with one query that reads the catalogs through their indexes", async () => {
    const pool = newPool(), schema = newSchema(), catalog: [string, unknown[]][] = [];
    await open.state(pool, schema);
    await open.state(interceptPool(pool, (send, sql, values = []) => {
      if (sql.includes("pg_class")) catalog.push([sql, values]);
      return send();
    }), schema);
    expect(catalog).toHaveLength(1);
    // The catalogs of a test database are small enough to read whole, so ask for the plan of a large one.
    const planner = newPool({ options: "-c enable_seqscan=off" });
    const plan = JSON.stringify((await planner.query("EXPLAIN (FORMAT JSON) " + catalog[0]![0], catalog[0]![1])).rows);
    expect(plan).toContain("pg_class_relname_nsp_index");
    expect(plan).toContain("pg_type_typname_nsp_index");
  });
});
