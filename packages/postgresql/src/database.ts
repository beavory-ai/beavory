import type { Pool } from "pg";
import { fail } from "@beavory/core";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const DEFAULT_SCHEMA = "public";
const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
/** PostgreSQL cuts names after 63 bytes. The longest one after the prefix is an index of a vector collection, with 33. */
const MAX_NAMESPACE_LENGTH = 29;

export interface PostgresqlStorageOptions {
  pool: Pool;
  /** The PostgreSQL schema of the tables. Default `public`; a missing one is created. */
  schema?: string;
  /** Put before the name of every table and index, with an underscore. At most 29 characters. Default none. */
  namespace?: string;
}

export interface Database {
  readonly pool: Pool;
  readonly schema: string;
  readonly prefix: string;
  /** The quoted name with the schema and the prefix. */
  readonly table: (name: string) => string;
}

export function openDatabase(options: PostgresqlStorageOptions): Database {
  if (!options.pool || typeof options.pool.connect !== "function")
    fail(INVALID_CONFIGURATION, "pool must implement connect");
  const schema = options.schema === undefined ? DEFAULT_SCHEMA : options.schema;
  if (typeof schema !== "string" || !IDENTIFIER.test(schema))
    fail(INVALID_CONFIGURATION, "Invalid PostgreSQL schema name");
  const { namespace } = options;
  if (namespace !== undefined && (typeof namespace !== "string" || !IDENTIFIER.test(namespace) || namespace.length > MAX_NAMESPACE_LENGTH))
    fail(INVALID_CONFIGURATION, `PostgreSQL namespace must be an ASCII identifier of at most ${MAX_NAMESPACE_LENGTH} characters`);
  const prefix = namespace === undefined ? "" : `${namespace}_`;
  const table = (name: string) => `"${schema}"."${prefix}${name}"`;
  return { pool: options.pool, schema, prefix, table };
}
