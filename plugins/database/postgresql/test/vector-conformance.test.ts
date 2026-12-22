import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterEach, describe } from "vitest";
import { vectorStoreConformance } from "@tessar/rag/testing/vector-store-conformance";
import { PostgresqlVectorStore } from "../src/vector.js";

const connectionString = process.env.TESSAR_TEST_POSTGRES_URL;
const schemas: string[] = [];
const pools: Pool[] = [];

afterEach(async () => {
  const admin = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  try {
    for (const schema of schemas.splice(0)) {
      if (!/^tessar_test_[0-9a-f]{32}$/.test(schema)) throw Error("Unsafe test schema cleanup");
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  } finally {
    await Promise.all([...pools.splice(0), admin].map((pool) => pool.end()));
  }
});

describe.skipIf(!connectionString)("PostgreSQL vector store conformance (requires TESSAR_TEST_POSTGRES_URL)", () => {
  vectorStoreConformance("postgresql vector store", async ({ embedding }) => {
    const schema = "tessar_test_" + randomUUID().replaceAll("-", "");
    schemas.push(schema);
    const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
    pools.push(pool);
    return new PostgresqlVectorStore({ pool, schema, embedding, collection: randomUUID() });
  }, { maxDimensions: 2000 });
});
