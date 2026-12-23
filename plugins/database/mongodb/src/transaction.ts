import { setTimeout as delay } from "node:timers/promises";
import { MONGO_ERROR_CODE } from "./error-codes.js";
import { MongoError, MongoErrorLabel, MongoServerError, type ClientSession } from "mongodb";
import { fail, TessarError } from "@tessar/core";
import type { Database } from "./database.js";

const COMMIT_CONFLICT = "CommitConflict";
const INVALID_CONFIGURATION = "InvalidConfiguration";
/** Someone else created a collection, an index or a document since the check. */
const NAME_TAKEN: readonly unknown[] = [
  MONGO_ERROR_CODE.NAMESPACE_EXISTS, MONGO_ERROR_CODE.INDEX_OPTIONS_CONFLICT, MONGO_ERROR_CODE.INDEX_KEY_SPECS_CONFLICT, MONGO_ERROR_CODE.DUPLICATE_KEY,
];
/** With the delays below, some five seconds: other openings and locks of running work end meanwhile. */
const OPENING_ATTEMPTS = 12;
/** A refusal can come from a check that another opening's transaction cut in two. */
const REFUSAL_ATTEMPTS = 3;
const OPENING_DELAY_MS = 10;
const MAX_OPENING_DELAY_MS = 1000;
export const KEY_EXISTS = "Storage key already exists";

export async function transaction<T>(
  db: Database,
  action: (session: ClientSession) => Promise<T>,
): Promise<T> {
  const session = db.database.client.startSession();
  let failed = false;
  try {
    return (await session.withTransaction(() => action(session), {
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
      readPreference: "primary",
    }))!;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { await session.endSession(); }
    catch (error) { if (!failed) throw error; }
  }
}

/**
 * Creates collections and their first documents, all or none. It runs once: when it aborts, the caller has to check again what
 * exists. Creating collections needs the read concern `local`.
 */
export async function schemaTransaction(db: Database, action: (session: ClientSession) => Promise<void>): Promise<void> {
  const session = db.database.client.startSession();
  try {
    session.startTransaction({ readConcern: { level: "local" }, writeConcern: { w: "majority" }, readPreference: "primary" });
    await action(session);
    await session.commitTransaction();
  } finally {
    // Aborts a transaction that did not commit.
    await session.endSession();
  }
}

/** Runs `open`, which checks what exists and creates the rest, again when others changed something in between. */
export async function retryOpening(open: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt++)
    try {
      return await open();
    } catch (error) {
      const refused = TessarError.isInstance(error), nameTaken = error instanceof MongoServerError && NAME_TAKEN.includes(error.code);
      const transient = error instanceof MongoError
        && (error.hasErrorLabel(MongoErrorLabel.TransientTransactionError) || error.hasErrorLabel(MongoErrorLabel.UnknownTransactionCommitResult));
      if (!(refused ? attempt < REFUSAL_ATTEMPTS : (nameTaken || transient) && attempt < OPENING_ATTEMPTS)) {
        if (nameTaken) throw new TessarError(INVALID_CONFIGURATION, `MongoDB does not accept a collection or index Tessar needs: ${error.message}`, { cause: error });
        throw error;
      }
      await delay(Math.min(OPENING_DELAY_MS * 2 ** (attempt - 1), MAX_OPENING_DELAY_MS));
    }
}

export async function storageTransaction<T>(
  db: Database,
  action: (session: ClientSession) => Promise<T>,
): Promise<T> {
  try {
    return await transaction(db, action);
  } catch (error) {
    if (isDuplicateKey(error)) fail(COMMIT_CONFLICT, KEY_EXISTS);
    throw error;
  }
}

export const isDuplicateKey = (error: unknown): boolean =>
  error instanceof MongoServerError && error.code === MONGO_ERROR_CODE.DUPLICATE_KEY;
