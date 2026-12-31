import { randomUUID } from "node:crypto";
import { Pool, type PoolClient, type PoolConfig, type QueryResult } from "pg";
import { afterEach } from "vitest";

export const connectionString = process.env.BEAVORY_TEST_POSTGRES_URL;

/** Pools and random schemas for the tests of one file; after each test the schemas are dropped and the pools ended. */
export function testDatabase() {
  const schemas: string[] = [], pools: Pool[] = [];
  const newPool = (config: PoolConfig = {}) => {
    const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000, ...config });
    pools.push(pool);
    return pool;
  };
  const newSchema = () => {
    const schema = "beavory_test_" + randomUUID().replaceAll("-", "");
    schemas.push(schema);
    return schema;
  };
  afterEach(async () => {
    try {
      if (!schemas.length) return;
      const admin = newPool();
      for (const schema of schemas.splice(0)) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await Promise.all(pools.splice(0).map((pool) => pool.end()));
    }
  });
  return { newPool, newSchema };
}

type Send = () => Promise<QueryResult>;
/** `pool` with every statement of its clients and its own passed through `query`, which calls `send` to run it. */
export function interceptPool(pool: Pool, query: (send: Send, sql: string, values?: unknown[]) => Promise<unknown>): Pool {
  return {
    query: (sql: string, values?: unknown[]) => query(() => pool.query(sql, values), sql, values),
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (sql: string, values?: unknown[]) => query(() => client.query(sql, values), sql, values),
        release: client.release.bind(client),
      } as unknown as PoolClient;
    },
  } as unknown as Pool;
}
