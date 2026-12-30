import Database from "libsql";
import { LibsqlStorage } from "@beavory/libsql";

export function createStorage() {
  const path = process.env.LIBSQL_PATH;
  if (!path) throw new Error("Set LIBSQL_PATH in .env.");
  const database = new Database(path);
  return { storage: new LibsqlStorage({ database }), close: () => database.close() };
}
