import Database from "libsql";
import { onTestFinished } from "vitest";

export function createTestDatabase(filename: string): Database.Database {
  const database = new Database(filename);
  database.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
  // A test may have closed it already.
  onTestFinished(() => { if (database.open) database.close(); });
  return database;
}
