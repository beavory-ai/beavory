import type { PoolClient } from "pg";
import { fail } from "@tessar/core";
import type { Database } from "./database.js";

export async function transaction<T>(
  db: Database,
  action: (client: PoolClient) => Promise<T>,
  keys?: readonly string[],
): Promise<T> {
  const client = await db.pool.connect();
  let discard: Error | true | undefined;
  try {
    // Writes read after taking their locks, so they must see what the previous lock holder committed:
    // READ COMMITTED explicitly, whatever the server's default_transaction_isolation is.
    await client.query(
      keys ? "BEGIN ISOLATION LEVEL READ COMMITTED" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    // Sorted resource locks also serialize creation, where no row exists to lock yet.
    for (const key of [...new Set(keys ?? [])].sort())
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
        [db.schema + ":" + key],
      );
    const result = await action(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      discard = rollbackError instanceof Error ? rollbackError : true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function storageTransaction<T>(
  db: Database,
  action: (client: PoolClient) => Promise<T>,
  keys?: readonly string[],
): Promise<T> {
  try {
    return await transaction(db, action, keys);
  } catch (error) {
    if ((error as { code?: string }).code === "23505")
      fail("CommitConflict", "Storage key already exists");
    throw error;
  }
}
