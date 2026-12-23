import type { PoolClient } from "pg";
import { fail } from "@tessar/core";
import type { Database } from "./database.js";

const COMMIT_CONFLICT = "CommitConflict";
const UNIQUE_VIOLATION = "23505";
export const KEY_EXISTS = "Storage key already exists";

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
    // unnest keeps the order of the array, so one statement takes them one after another.
    if (keys?.length)
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended(key,0)) FROM unnest($1::text[]) AS key",
        [[...new Set(keys)].sort().map((key) => db.schema + ":" + key)],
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
    if (isUniqueViolation(error)) fail(COMMIT_CONFLICT, KEY_EXISTS);
    throw error;
  }
}

export const isUniqueViolation = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === UNIQUE_VIOLATION;
