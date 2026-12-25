import { randomUUID } from "node:crypto";
import { MongoClient, type Db, type MongoClientOptions } from "mongodb";
import { afterEach } from "vitest";

export const uri = process.env.BEAVORY_TEST_MONGODB_URL;

/** Limits for a slow machine: each test builds and drops databases of its own. */
export const TEST_TIMEOUT_MS = 60_000;
export const SERVER_SELECTION_TIMEOUT_MS = 30_000;

/** Clients and random databases for the tests of one file; after each test the databases are dropped and the clients closed. */
export function testDatabase() {
  const names: string[] = [], clients: MongoClient[] = [];
  const newClient = (options: MongoClientOptions = {}) => {
    const client = new MongoClient(uri!, { serverSelectionTimeoutMS: SERVER_SELECTION_TIMEOUT_MS, ...options });
    clients.push(client);
    return client;
  };
  const newName = () => {
    const name = "beavory_test_" + randomUUID().replaceAll("-", "");
    names.push(name);
    return name;
  };
  const newDatabase = (): Db => newClient().db(newName());
  afterEach(async () => {
    try {
      if (!names.length) return;
      const admin = newClient();
      for (const name of names.splice(0)) await admin.db(name).dropDatabase();
    } finally {
      await Promise.all(clients.splice(0).map((client) => client.close()));
    }
  }, TEST_TIMEOUT_MS);
  return { newClient, newName, newDatabase };
}
