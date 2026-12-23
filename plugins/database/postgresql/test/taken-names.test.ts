import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { createPostgresqlBackend } from "../src/index.js";
import { createPostgresqlGraphStore } from "../src/graph.js";
import { PostgresqlVectorStore } from "../src/vector.js";

const connectionString = process.env.TESSAR_TEST_POSTGRES_URL;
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
  vector: (pool: Pool, schema: string): Promise<unknown> => new PostgresqlVectorStore({ pool, schema, embedding }).info(),
};
type Kind = keyof typeof open;
const COLLECTION = "v_" + createHash("sha256").update("default").digest("hex").slice(0, 40);

const schemas: string[] = [], pools: Pool[] = [];
const newSchema = () => {
  const schema = "tessar_test_" + randomUUID().replaceAll("-", "");
  schemas.push(schema);
  return schema;
};
const newPool = () => {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  pools.push(pool);
  return pool;
};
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

afterEach(async () => {
  const admin = newPool();
  for (const schema of schemas.splice(0)) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
});

describe.skipIf(!connectionString)("PostgreSQL names taken by the application (requires TESSAR_TEST_POSTGRES_URL)", () => {
  it.each<[Kind, string, string]>([
    ["state", "sessions", "CREATE TABLE sessions(id integer PRIMARY KEY,username text); INSERT INTO sessions VALUES(1,'kept')"],
    // The right names with another type, and the right columns with one more.
    ["state", "leases", "CREATE TABLE leases(thread_id text,owner_token text,fencing_token integer,expires_at timestamptz)"],
    ["state", "leases", "CREATE TABLE leases(thread_id text,owner_token text,fencing_token bigint,expires_at timestamptz,late timestamptz)"],
    // Exactly Tessar's columns, but without the other tables Tessar creates with them.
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
    expect(error).toMatchObject({ name: kind === "vector" ? "TessarRagError" : "TessarError", code: "InvalidConfiguration" });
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
    for (const kind of ["state", "graph", "vector"] as const) await open[kind](pool, schema);
    expect((await pool.query(`SELECT id FROM "${schema}"."Sessions"`)).rows).toEqual([{ id: 7 }]);
  });

  it.each([["state", "graph", "vector"], ["graph", "vector", "state"], ["vector", "state", "graph"]] as const)(
    "opens %s, %s and %s storage in one schema, again and again", async (...kinds) => {
      const pool = newPool(), schema = newSchema();
      for (const kind of [...kinds, ...kinds]) await open[kind](pool, schema);
    });

  it.each<[Kind, string, string]>([
    ["state", "records", "DROP TABLE records"],
    ["graph", "graph_steps", "DROP TABLE graph_steps"],
    ["vector", COLLECTION, `DROP TABLE ${COLLECTION}`],
    ["vector", COLLECTION, "DELETE FROM vector_collections"],
  ])("refuses %s storage that lost a part of what Tessar creates together: %s", async (kind, name, sql) => {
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
      name: "TessarRagError", code: "InvalidConfiguration", message: expect.stringContaining(`"${COLLECTION}_cos"`),
    });
    expect(await contentOf(pool, schema)).toEqual(before);
  });

  it("lets several pools open state, graph and vector storage in the same empty schemas at once", async () => {
    const opening = Array.from({ length: OPENING_POOLS }, newPool);
    for (let index = 0; index < EMPTY_SCHEMAS; index++) {
      const schema = newSchema();
      await Promise.all(opening.flatMap((pool) => Object.values(open).map((open) => open(pool, schema))));
    }
  });

  it("checks the names with one query that reads the catalogs through their indexes", async () => {
    const pool = newPool(), schema = newSchema(), catalog: [string, unknown[]][] = [];
    await open.state(pool, schema);
    const counted = {
      connect: async () => {
        const client = await pool.connect();
        return {
          release: client.release.bind(client), query: (sql: string, values: unknown[]) => {
            if (sql.includes("pg_class")) catalog.push([sql, values]);
            return client.query(sql, values);
          }
        };
      }
    } as unknown as Pool;
    await open.state(counted, schema);
    expect(catalog).toHaveLength(1);
    // The catalogs of a test database are small enough to read whole, so ask for the plan of a large one.
    const planner = new Pool({ connectionString, options: "-c enable_seqscan=off" });
    pools.push(planner);
    const plan = JSON.stringify((await planner.query("EXPLAIN (FORMAT JSON) " + catalog[0]![0], catalog[0]![1])).rows);
    expect(plan).toContain("pg_class_relname_nsp_index");
    expect(plan).toContain("pg_type_typname_nsp_index");
  });
});
