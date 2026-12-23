import { randomUUID } from "node:crypto";
import { MongoClient, type Db, type MongoClientOptions } from "mongodb";
import { afterEach } from "vitest";

export const uri = process.env.TESSAR_TEST_MONGODB_URL;

/** Clients and random databases for the tests of one file; after each test the databases are dropped and the clients closed. */
export function testDatabase() {
  const names: string[] = [], clients: MongoClient[] = [];
  const newClient = (options: MongoClientOptions = {}) => {
    const client = new MongoClient(uri!, { serverSelectionTimeoutMS: 5000, ...options });
    clients.push(client);
    return client;
  };
  const newName = () => {
    const name = "tessar_test_" + randomUUID().replaceAll("-", "");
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
  });
  return { newClient, newName, newDatabase };
}
