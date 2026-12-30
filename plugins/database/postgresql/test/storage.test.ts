import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { Agent, Controller } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { PostgresqlStorage } from "../src/index.js";
import { PostgresqlVectorStore } from "../src/vector.js";
import { connectionString, testDatabase } from "./database-fixture.js";

const { newPool, newSchema } = testDatabase();
const embedding = {
  ref: { providerId: "fixture", modelId: "model" },
  embedDocuments: async (input: readonly unknown[]) => input.map(() => [1, 0]),
  embedQuery: async () => [1, 0],
};
const content = { text: "text", format: "text" as const, metadata: {} };
const relations = async (pool: Pool, schema: string) =>
  (await pool.query("SELECT relname FROM pg_class WHERE relnamespace=$1::regnamespace AND relkind IN ('r','i')", [`"${schema}"`])).rows.map((row) => row.relname as string);
const openAll = async (storage: PostgresqlStorage) => { await storage.state(); await storage.graph(); await storage.evals(); };

it("refuses a wrong pool, schema or namespace where it is written", () => {
  const pool = { connect() { } } as unknown as Pool;
  for (const options of [{ pool: {} as Pool }, { pool, schema: "a-b" }, { pool, namespace: "a-b" }, { pool, namespace: "" }, { pool, namespace: 1 as never }, { pool, namespace: "n".repeat(30) }])
    expect(() => new PostgresqlStorage(options)).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});

describe.skipIf(!connectionString)("PostgreSQL storage (requires BEAVORY_TEST_POSTGRES_URL)", () => {
  it("creates the tables of a part when something first uses it, and opens it once for everyone", async () => {
    const pool = newPool(), schema = newSchema(), storage = new PostgresqlStorage({ pool, schema });
    expect((await pool.query("SELECT 1 FROM pg_namespace WHERE nspname=$1", [schema])).rows).toEqual([]);
    const [first, second] = await Promise.all([storage.graph(), storage.graph()]);
    expect(second).toBe(first);
    expect((await relations(pool, schema)).filter((name) => !/_(pkey|page|status|scope)$/.test(name)).sort()).toEqual(["graph_agents", "graph_runs", "graph_steps"]);
  });

  it("keeps every table and index behind its namespace, so an application's sessions stay its own", async () => {
    const pool = newPool(), schema = newSchema();
    await pool.query(`CREATE SCHEMA "${schema}"; CREATE TABLE "${schema}".sessions(id integer); INSERT INTO "${schema}".sessions VALUES(7)`);
    await expect(new PostgresqlStorage({ pool, schema }).state()).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringMatching(/"sessions".*namespace option/) });
    const before = await relations(pool, schema), options = { pool, schema, namespace: "beavory" };
    await openAll(new PostgresqlStorage(options));
    await new PostgresqlVectorStore({ ...options, embedding }).insert([content]);
    const added = (await relations(pool, schema)).filter((name) => !before.includes(name));
    expect(added).toEqual(expect.arrayContaining(["beavory_sessions", "beavory_sessions_page", "beavory_graph_runs", "beavory_eval_cases", "beavory_vector_collections"]));
    expect(added.filter((name) => !name.startsWith("beavory_"))).toEqual([]);
    // Opened again, it recognizes them as its own.
    await openAll(new PostgresqlStorage(options));
    const vectors = new PostgresqlVectorStore({ ...options, embedding });
    expect(await vectors.search("text", { topK: 1 })).toHaveLength(1);
    expect((await pool.query(`SELECT id FROM "${schema}".sessions`)).rows).toEqual([{ id: 7 }]);
  });

  it("keeps two namespaces of one schema apart", async () => {
    const pool = newPool(), schema = newSchema();
    const [a, b] = await Promise.all(["a", "b"].map((namespace) => new PostgresqlStorage({ pool, schema, namespace }).graph()));
    const run = await a!.create({ graphId: "g", input: null });
    expect(await b!.get("g", run.runId)).toBeNull();
    expect(await a!.get("g", run.runId)).toMatchObject({ runId: run.runId });
    const ofA = new PostgresqlVectorStore({ pool, schema, namespace: "a", embedding }), ofB = new PostgresqlVectorStore({ pool, schema, namespace: "b", embedding });
    const [id] = await ofA.insert([content]);
    expect(await ofB.get(id!)).toBeNull();
  });

  it("fits the longest namespace into every name", async () => {
    const pool = newPool(), schema = newSchema(), namespace = "n".repeat(29), options = { pool, schema, namespace };
    await openAll(new PostgresqlStorage(options));
    const vectors = new PostgresqlVectorStore({ ...options, embedding });
    await vectors.insert([content]);
    expect(await vectors.search("text", { topK: 1 })).toHaveLength(1);
    // PostgreSQL would cut a longer name, and Beavory would not find it again.
    await openAll(new PostgresqlStorage(options));
    expect(await relations(pool, schema)).toContainEqual(expect.stringMatching(/^n{29}_v_[0-9a-f]{24}_native$/));
  });

  it("opens again after it failed", async () => {
    const pool = newPool(), schema = newSchema(), storage = new PostgresqlStorage({ pool, schema });
    await pool.query(`CREATE SCHEMA "${schema}"; CREATE TABLE "${schema}".threads(id integer)`);
    await expect(storage.state()).rejects.toMatchObject({ code: "InvalidConfiguration" });
    await pool.query(`DROP TABLE "${schema}".threads`);
    await expect(storage.state()).resolves.toBeDefined();
  });

  it("two Controllers share it, and one that is disposed leaves it open for the other", async () => {
    const storage = new PostgresqlStorage({ pool: newPool(), schema: newSchema() });
    const [first, second] = ["one", "two"].map((id) => new Controller({ id: `share-${id}`, agent: new Agent({ id: `share-${id}`, model: new MockModel([{ text: "hello" }]) }), storage }));
    await Promise.all([first!.initialize(), second!.initialize()]);
    await first!.dispose();
    await expect(second!.agent.generate("Hi")).resolves.toMatchObject({ status: "completed" });
    await second!.dispose();
  });
});
