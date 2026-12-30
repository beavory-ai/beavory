import { Pool } from "pg";
import { PostgresqlStorage } from "@beavory/postgresql";

export function createStorage() {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error("Set POSTGRES_URL in .env.");
  const pool = new Pool({ connectionString });
  return { storage: new PostgresqlStorage({ pool }), close: () => pool.end() };
}
