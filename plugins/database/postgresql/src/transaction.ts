import type { PoolClient } from "pg";
import { BeavoryError, fail } from "@beavory/core";
import type { Database } from "./database.js";

const COMMIT_CONFLICT = "CommitConflict";
const INVALID_DATA = "InvalidData";
const UNIQUE_VIOLATION = "23505";
const PROGRAM_LIMIT_EXCEEDED = "54000";
const INVALID_TEXT = "22021";
const NUL = "\u0000";
/** A unique violation in the catalogs, or a table, index, type or schema that exists. */
const NAME_TAKEN: readonly (string | undefined)[] = [UNIQUE_VIOLATION, "42P07", "42710", "42P06"];
/** The first two can meet a new schema and then a new table; a third needs yet another writer. */
const NAME_ATTEMPTS = 3;
/** Whether PostgreSQL refuses this parameter. */
export const hasNul = (value: unknown): boolean => typeof value === "string" && value.includes(NUL);
export const KEY_EXISTS = "Storage key already exists";

export async function transaction<T>(
  db: Database,
  action: (client: PoolClient) => Promise<T>,
  keys?: readonly string[],
  shared = false,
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
        `SELECT pg_advisory_xact_lock${shared ? "_shared" : ""}(hashtextextended(key,0)) FROM unnest($1::text[]) AS key`,
        [[...new Set(keys)].sort().map((key) => (db.schema + ":" + key).replaceAll(NUL, "\\0"))],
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
    if ((error as { code?: string } | null)?.code === INVALID_TEXT) throw new BeavoryError(INVALID_DATA, "PostgreSQL cannot store text with U+0000", { cause: error });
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

/**
 * Runs a transaction that checks names and then creates them. When someone else created one in between, a new run sees it:
 * it then refuses the name or finds Beavory's own tables complete.
 */
export async function retryTakenNames<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++)
    try {
      return await run();
    } catch (error) {
      if (attempt === NAME_ATTEMPTS || !NAME_TAKEN.includes((error as { code?: string } | null)?.code)) throw error;
    }
}

/** An index row, and so an id, has a size limit in PostgreSQL. */
export function refuseLongId(error: unknown): never {
  if ((error as { code?: string } | null)?.code === PROGRAM_LIMIT_EXCEEDED) throw new BeavoryError(INVALID_DATA, "PostgreSQL cannot store an id this long", { cause: error });
  throw error;
}

export const isUniqueViolation = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === UNIQUE_VIOLATION;
