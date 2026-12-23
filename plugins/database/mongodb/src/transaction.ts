import { MONGO_ERROR_CODE } from "./error-codes.js";
import { MongoServerError, type ClientSession } from "mongodb";
import { fail } from "@tessar/core";
import type { Database } from "./database.js";

const COMMIT_CONFLICT = "CommitConflict";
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
