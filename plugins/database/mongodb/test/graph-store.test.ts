import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { afterEach, describe, expect, it } from "vitest";
import type { GraphStore } from "@tessar/graph";
import { graphStoreConformance } from "@tessar/graph/testing";
import { createMongoDBGraphStore } from "../src/graph.js";

const uri = process.env.TESSAR_TEST_MONGODB_URL;
const databases: string[] = [];
const clients: MongoClient[] = [];
const stores: GraphStore[] = [];

async function open(databaseName = "tessar_test_" + randomUUID().replaceAll("-", ""), namespace?: string) {
  if (!databases.includes(databaseName)) databases.push(databaseName);
  const client = new MongoClient(uri!);
  clients.push(client);
  await client.connect();
  const store = await createMongoDBGraphStore({ database: client.db(databaseName), namespace });
  stores.push(store);
  return store;
}

afterEach(async () => {
  if (!clients.length) return;
  await Promise.all(stores.splice(0).map((store) => store.close()));
  const admin = new MongoClient(uri!);
  try {
    for (const name of databases.splice(0)) {
      if (!/^tessar_test_[a-f0-9]{32}$/.test(name)) throw Error("Unsafe cleanup database");
      await admin.db(name).dropDatabase();
    }
  } finally {
    for (const client of clients.splice(0)) await client.close();
    await admin.close();
  }
});

describe.skipIf(!uri)("MongoDB graph store (requires TESSAR_TEST_MONGODB_URL)", () => {
  graphStoreConformance("mongodb graph store", () => open());

  it("namespaces isolate graph stores", async () => {
    const name = "tessar_test_" + randomUUID().replaceAll("-", "");
    const a = await open(name, "a");
    const b = await open(name, "b");
    const run = await a.create({ graphId: "g", input: null });
    expect(await b.get("g", run.runId)).toBeNull();
    expect((await b.list({ graphId: "g" })).items).toEqual([]);
  });

  it("a reopened store sees earlier runs", async () => {
    const name = "tessar_test_" + randomUUID().replaceAll("-", "");
    const run = await (await open(name)).create({ graphId: "g", input: { a: 1 } });
    expect(await (await open(name)).get("g", run.runId)).toMatchObject({ status: "running", input: { a: 1 } });
  });
});
