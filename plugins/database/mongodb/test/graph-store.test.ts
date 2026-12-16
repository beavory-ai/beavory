import { randomUUID } from "node:crypto";
import { Collection, MongoClient } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("reads graph steps from the snapshot used for the scoped run lookup", async () => {
    const name = "tessar_test_" + randomUUID().replaceAll("-", "");
    const reader = await open(name), writer = await open(name);
    const run = await writer.create({ graphId: "g", scope: { userId: "reader" }, input: null });
    const findOne = Collection.prototype.findOne;
    const spy = vi.spyOn(Collection.prototype, "findOne").mockImplementationOnce(async function (this: Collection, ...args) {
      const result = await findOne.apply(this, args);
      await writer.step(run.graphId, run.runId, run.version, { index: 0, nodes: [], updates: {}, state: {} });
      return result;
    });
    try {
      expect((await reader.steps(run.graphId, run.runId, { scope: run.scope })).items).toEqual([]);
      expect((await reader.steps(run.graphId, run.runId, { scope: run.scope })).items).toHaveLength(1);
    } finally { spy.mockRestore(); }
  });

  it("listing runs by status has an index", async () => {
    const name = "tessar_test_" + randomUUID().replaceAll("-", "");
    await open(name);
    const indexes = await clients.at(-1)!.db(name).collection("tessar_graph_runs").indexes();
    expect(indexes.map((index) => Object.keys(index.key).join(","))).toContain("graphId,status,sortDate,runId");
  });

  it("collections a developer created with a non-simple collation are rejected", async () => {
    const name = "tessar_test_" + randomUUID().replaceAll("-", "");
    databases.push(name);
    const client = new MongoClient(uri!);
    clients.push(client);
    await client.connect();
    for (const collection of ["tessar_graph_runs", "tessar_graph_steps"])
      await client.db(name).createCollection(collection, { collation: { locale: "en", strength: 2 } });
    // Their unique _id index would treat run ids "R" and "r" as the same run.
    await expect(open(name)).rejects.toMatchObject({
      code: "InvalidConfiguration", message: expect.stringContaining("tessar_graph_runs must use the simple collation"),
    });
  });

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
