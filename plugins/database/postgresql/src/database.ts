import type { Pool } from "pg";
import { fail } from "@beavory/core";

const INVALID_CONFIGURATION = "InvalidConfiguration";

export interface PostgresqlStorageOptions {
  pool: Pool;
  schema?: string;
}

export interface Database {
  readonly pool: Pool;
  readonly schema: string;
  readonly table: (name: string) => string;
}

export function openDatabase(options: PostgresqlStorageOptions): Database {
  if (!options.pool || typeof options.pool.connect !== "function")
    fail(INVALID_CONFIGURATION, "pool must implement connect");
  const schema = options.schema === undefined ? "beavory" : options.schema;
  if (typeof schema !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(schema))
    fail(INVALID_CONFIGURATION, "Invalid PostgreSQL schema name");
  const table = (name: string) => `"${schema}"."${name}"`;
  return { pool: options.pool, schema, table };
}
