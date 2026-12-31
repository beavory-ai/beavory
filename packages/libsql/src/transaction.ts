import { fail } from "@beavory/core";
import type { Database } from "./database.js";

const COMMIT_CONFLICT = "CommitConflict";
const UNIQUE_VIOLATIONS: readonly (string | undefined)[] = ["SQLITE_CONSTRAINT_UNIQUE", "SQLITE_CONSTRAINT_PRIMARYKEY"];
const KEY_EXISTS = "Storage key already exists";

/**
 * Every write runs in one, also a single statement: inside a transaction that the application holds open on this connection, `BEGIN` fails,
 * where the statement alone would be told as stored and then lost with a rollback.
 */
export function transaction<T>(db: Database, action: () => T, mode: "read" | "write" = "write"): T {
  db.exec(mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* Preserve the original driver error. */ }
    throw error;
  }
}

/** A write transaction of the state storage: a key that is taken is a conflict. */
export function storageTransaction<T>(db: Database, action: () => T): T {
  try {
    return transaction(db, action);
  } catch (error) {
    if (UNIQUE_VIOLATIONS.includes((error as { code?: string } | null)?.code)) fail(COMMIT_CONFLICT, KEY_EXISTS);
    throw error;
  }
}
