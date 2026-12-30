import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { createPostgresqlBackend } from "../src/backend.js";
import { createPostgresqlEvalStore } from "../src/eval-store.js";
import { createPostgresqlGraphStore } from "../src/graph-store.js";
import { PostgresqlVectorStore } from "../src/vector.js";

const connectionString = process.env.BEAVORY_TEST_POSTGRES_URL;
/** PostgreSQL cuts a longer identifier, so two names could become one. */
const MAX_IDENTIFIER_BYTES = 63;
const embedding = {
  ref: { providerId: "fixture", modelId: "model" },
  embedDocuments: async (input: readonly unknown[]) => input.map(() => [1, 0]),
  embedQuery: async () => [1, 0],
};

it.skipIf(!connectionString)("names tables and indexes without a beavory prefix, all shorter than PostgreSQL cuts them", async () => {
  const schema = "beavory_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  try {
    await createPostgresqlBackend({ pool, schema });
    await createPostgresqlEvalStore({ pool, schema });
    await createPostgresqlGraphStore({ pool, schema });
    for (const collection of ["default", "x".repeat(200)])
      await new PostgresqlVectorStore({ pool, schema, embedding, collection }).insert([{ text: "text", format: "text", metadata: {} }]);
    const { rows } = await pool.query("SELECT relname FROM pg_class WHERE relnamespace=$1::regnamespace", [`"${schema}"`]);
    const names = rows.map((row) => row.relname as string);
    expect(names).toEqual(expect.arrayContaining(["sessions", "sessions_page", "eval_cases", "graph_runs", "graph_runs_page", "vector_collections"]));
    expect(names.filter((name) => /^v_[0-9a-f]{40}$/.test(name))).toHaveLength(2);
    expect(names.filter((name) => /^v_[0-9a-f]{40}_cos$/.test(name))).toHaveLength(2);
    expect(names.filter((name) => /beavory/i.test(name))).toEqual([]);
    expect(names.filter((name) => Buffer.byteLength(name) >= MAX_IDENTIFIER_BYTES)).toEqual([]);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
});
