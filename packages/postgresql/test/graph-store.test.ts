import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import type { GraphStore } from "@beavory/graph";
import { graphStoreConformance } from "@beavory/graph/testing";
import { createPostgresqlGraphStore } from "../src/graph-store.js";

const connectionString = process.env.BEAVORY_TEST_POSTGRES_URL;
const schemas: string[] = [];
const pools: Pool[] = [];
const stores: GraphStore[] = [];

async function open(schema = "beavory_test_" + randomUUID().replaceAll("-", ""), options?: string) {
  if (!schemas.includes(schema)) schemas.push(schema);
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000, ...(options ? { options } : {}) });
  pools.push(pool);
  const store = await createPostgresqlGraphStore({ pool, schema });
  stores.push(store);
  return store;
}

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  const admin = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  try {
    for (const schema of schemas.splice(0)) {
      if (!/^beavory_test_[0-9a-f]{32}$/.test(schema)) throw Error("Unsafe test schema cleanup");
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  } finally {
    await Promise.all([...pools.splice(0), admin].map((pool) => pool.end()));
  }
});

describe.skipIf(!connectionString)("PostgreSQL graph store (requires BEAVORY_TEST_POSTGRES_URL)", () => {
  graphStoreConformance("postgresql graph store", () => open());

  it("schemas isolate graph stores", async () => {
    const a = await open();
    const b = await open();
    const run = await a.create({ graphId: "g", input: null });
    expect(await b.get("g", run.runId)).toBeNull();
    expect((await b.list({ graphId: "g" })).items).toEqual([]);
  });

  it("concurrent claims conflict cleanly when the server defaults to REPEATABLE READ", async () => {
    const store = await open(undefined, "-c default_transaction_isolation=repeatable\\ read");
    const run = await store.create({ graphId: "g", input: null });
    const suspended = await store.finish("g", run.runId, run.version, { status: "suspended", state: {}, interrupts: [], checkpoint: { version: 1 } as never });
    for (let attempt = 0; attempt < 5; attempt++) {
      const fresh = attempt === 0 ? suspended : await store.finish("g", run.runId, (await store.get("g", run.runId))!.version,
        { status: "suspended", state: {}, interrupts: [], checkpoint: { version: 1 } as never });
      const results = await Promise.allSettled(Array.from({ length: 4 }, () => store.claim("g", run.runId, fresh.version)));
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      for (const result of results.filter((result) => result.status === "rejected"))
        expect((result as PromiseRejectedResult).reason).toMatchObject({ code: "GraphRunConflict" });
    }
  });

  it("listing runs by status has an index", async () => {
    const schema = "beavory_test_" + randomUUID().replaceAll("-", "");
    await open(schema);
    const admin = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
    pools.push(admin);
    const { rows } = await admin.query("SELECT indexdef FROM pg_indexes WHERE schemaname=$1", [schema]);
    expect(rows.map((row) => row.indexdef).join("\n")).toMatch(/\(graph_id, status, created_at, run_id\)/);
  });

  it("a reopened store sees earlier runs", async () => {
    const schema = "beavory_test_" + randomUUID().replaceAll("-", "");
    const run = await (await open(schema)).create({ graphId: "g", input: { a: 1 } });
    expect(await (await open(schema)).get("g", run.runId)).toMatchObject({ status: "running", input: { a: 1 } });
  });
});
