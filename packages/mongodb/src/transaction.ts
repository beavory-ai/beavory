import { MONGO_ERROR_CODE } from "./error-codes.js";
import { MongoServerError, type ClientSession, type ReadConcernLevel } from "mongodb";
import { fail, BeavoryError } from "@beavory/core";
import type { Database } from "./database.js";

const COMMIT_CONFLICT = "CommitConflict";
const INVALID_DATA = "InvalidData";
const BUFFER_FULL = "ERR_OUT_OF_RANGE";
const INVALID_CONFIGURATION = "InvalidConfiguration";
/** Someone else created a collection, an index or a document since the check. */
const NAME_TAKEN: readonly unknown[] = [
  MONGO_ERROR_CODE.NAMESPACE_EXISTS, MONGO_ERROR_CODE.INDEX_OPTIONS_CONFLICT, MONGO_ERROR_CODE.INDEX_KEY_SPECS_CONFLICT, MONGO_ERROR_CODE.DUPLICATE_KEY,
];
/** Each new look finds what the winner of the last round created; more rounds mean that MongoDB refuses for another reason. */
const OPENING_ATTEMPTS = 5;
export const KEY_EXISTS = "Storage key already exists";

/** The driver runs `action` again after a transient error. Creating collections needs the read concern `local`. */
export async function transaction<T>(
  db: Database,
  action: (session: ClientSession) => Promise<T>,
  readConcern: ReadConcernLevel = "snapshot",
): Promise<T> {
  const session = db.database.client.startSession();
  let failed = false;
  try {
    return (await session.withTransaction(() => action(session), {
      readConcern: { level: readConcern },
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

/** Runs `open`, which checks what exists and creates the rest, again when someone else took a name in between. */
export async function retryOpening(open: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt++)
    try {
      return await open();
    } catch (error) {
      if (!(error instanceof MongoServerError && NAME_TAKEN.includes(error.code))) throw error;
      if (attempt === OPENING_ATTEMPTS)
        throw new BeavoryError(INVALID_CONFIGURATION, `MongoDB does not accept a collection or index Beavory needs: ${error.message}`, { cause: error });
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

/** A document has at most 16 MB. The driver refuses most larger ones itself, with the RangeError of its buffer. */
export function refuseTooLarge(error: unknown): never {
  const { code } = (error ?? {}) as { code?: unknown };
  if (code === BUFFER_FULL || code === MONGO_ERROR_CODE.OBJECT_TOO_LARGE || code === MONGO_ERROR_CODE.UPDATE_TOO_LARGE)
    throw new BeavoryError(INVALID_DATA, "MongoDB cannot store a record of more than 16 MB", { cause: error });
  throw error;
}

export const isDuplicateKey = (error: unknown): boolean =>
  error instanceof MongoServerError && error.code === MONGO_ERROR_CODE.DUPLICATE_KEY;
