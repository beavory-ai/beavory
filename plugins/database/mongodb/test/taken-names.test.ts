import { createHash } from "node:crypto";
import type { Db } from "mongodb";
import { describe, expect, it } from "vitest";
import { createMongoDBBackend } from "../src/backend.js";
import { createMongoDBEvalStore } from "../src/eval-store.js";
import { createMongoDBGraphStore } from "../src/graph-store.js";
import { MongoDBVectorStore } from "../src/vector.js";
import { TEST_TIMEOUT_MS, testDatabase, uri } from "./database-fixture.js";

const embedding = {
  ref: { providerId: "fixture", modelId: "model" },
  embedDocuments: async (input: readonly unknown[]) => input.map(() => [1, 0]),
  embedQuery: async () => [1, 0],
};
const vectors = (database: Db, namespace?: string) => new MongoDBVectorStore({ database, namespace, embedding });
const open = {
  state: (database: Db, namespace?: string): Promise<unknown> => createMongoDBBackend({ database, namespace }),
  graph: (database: Db, namespace?: string): Promise<unknown> => createMongoDBGraphStore({ database, namespace }),
  evals: (database: Db, namespace?: string): Promise<unknown> => createMongoDBEvalStore({ database, namespace }),
  vector: (database: Db, namespace?: string): Promise<unknown> => vectors(database, namespace).info(),
};
type Kind = keyof typeof open;
const KINDS = ["state", "graph", "evals", "vector"] as const;
const COLLECTION = "v_" + createHash("sha256").update("default").digest("hex").slice(0, 40);
const { newDatabase } = testDatabase();

/** Every collection and view with its options, indexes and documents. */
async function contentOf(database: Db) {
  const infos = await database.listCollections().toArray();
  return Promise.all(infos.sort((a, b) => a.name < b.name ? -1 : 1).map(async (info) => ({
    ...info, documents: await database.collection(info.name).find().toArray(),
    indexes: info.type === "collection" ? await database.collection(info.name).indexes() : [],
  })));
}
const empty = (name: string, options = {}) => (database: Db) => database.createCollection(name, options);
const insert = (name: string, document: object) => (database: Db) => database.collection(name).insertOne({ ...document });
const view = (name: string) => (database: Db) => database.createCollection(name, { viewOn: "posts", pipeline: [] });

describe.skipIf(!uri)("MongoDB names taken by the application (requires BEAVORY_TEST_MONGODB_URL)", { timeout: TEST_TIMEOUT_MS }, () => {
  it.each<[Kind, string, string, (database: Db) => Promise<unknown>]>([
    ["state", "sessions", "a document", insert("sessions", { username: "kept" })],
    ["state", "commits", "a document", insert("commits", { sha: "1" })],
    ["state", "sessions", "empty", empty("sessions")],
    ["state", "sessions", "empty, with a unique and a TTL index", async (database) => {
      await database.collection("sessions").createIndexes([{ key: { token: 1 }, unique: true }, { key: { at: 1 }, expireAfterSeconds: 60 }]);
    }],
    ["state", "commits", "capped", empty("commits", { capped: true, size: 4096 })],
    ["state", "leases", "empty, with a validator", empty("leases", { validator: { user: { $exists: true } } })],
    ["state", "schema", "empty", empty("schema")],
    ["graph", "graph_runs", "empty", empty("graph_runs")],
    ["vector", "vector_collections", "empty", empty("vector_collections")],
    ["vector", COLLECTION, "empty", empty(COLLECTION)],
    ["state", "sessions", "a view", view("sessions")],
    ["state", "records", "a time series", (database) => database.createCollection("records", { timeseries: { timeField: "at" } })],
    ["state", "schema", "a document", insert("schema", { type: "object" })],
    // The id of Beavory's marker, and nothing else of it.
    ["state", "schema", "a document with the marker's id", (database) => database.collection<{ _id: string; version: number }>("schema").insertOne({ _id: "state", version: 1 })],
    ["graph", "schema", "a document", insert("schema", { type: "object" })],
    ["vector", "schema", "a view", view("schema")],
    ["evals", "eval_results", "a document", insert("eval_results", { id: 1 })],
    ["graph", "graph_runs", "a document", insert("graph_runs", { id: 1 })],
    ["graph", "graph_steps", "a view", view("graph_steps")],
    ["vector", "vector_collections", "a document", insert("vector_collections", { id: 1 })],
    ["vector", COLLECTION, "a document", insert(COLLECTION, { text: "kept" })],
    ["vector", COLLECTION, "a time series", (database) => database.createCollection(COLLECTION, { timeseries: { timeField: "at" } })],
  ])("refuses to open %s storage when the application's %s is or holds: %s", async (kind, name, _what, create) => {
    const database = newDatabase();
    await create(database);
    const before = await contentOf(database);
    const error = await open[kind](database).then(() => null, (error) => error);
    expect(error).toMatchObject({ name: kind === "vector" ? "BeavoryRagError" : "BeavoryError", code: "InvalidConfiguration" });
    expect(error.message).toContain(`"${name}"`);
    expect(error.message).toContain("namespace option");
    expect(await contentOf(database)).toEqual(before);
    await open[kind](database, "app");
    await open[kind](database, "app");
  });

  it.each<[Kind, string, string]>([
    ["state", "commits", "threadId_1"], ["graph", "graph_steps", "graphId_1_runId_1_index_1"], ["vector", COLLECTION, "sequence"],
  ])("refuses %s storage when an index of %s has the name of another one Beavory needs", async (kind, name, index) => {
    const database = newDatabase();
    await open[kind](database);
    await database.collection(name).dropIndex(index);
    await database.collection(name).createIndex({ other: 1 }, { name: index });
    const before = await contentOf(database);
    await expect(open[kind](database)).rejects.toMatchObject({
      code: "InvalidConfiguration", message: expect.stringMatching(new RegExp(`"${name}".*"${index}"`)),
    });
    expect(await contentOf(database)).toEqual(before);
  });

  it("creates no missing index when it refuses a later collection", async () => {
    const database = newDatabase();
    await open.state(database);
    await database.collection("threads").dropIndex("parentThreadId_1");
    await database.collection("commits").dropIndex("threadId_1");
    await database.collection("commits").createIndex({ other: 1 }, { name: "threadId_1" });
    const before = await contentOf(database);
    await expect(open.state(database)).rejects.toMatchObject({ code: "InvalidConfiguration" });
    expect(await contentOf(database)).toEqual(before);
  });

  it.each<[Kind, string]>([
    ["state", "records"], ["state", "leases"], ["graph", "graph_steps"], ["vector", "vector_collections"], ["vector", COLLECTION],
  ])("refuses %s storage whose marker is there but %s is not", async (kind, name) => {
    const database = newDatabase();
    await open[kind](database);
    await database.collection(name).drop();
    const before = await contentOf(database);
    await expect(open[kind](database)).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining(`"${name}"`) });
    expect(await contentOf(database)).toEqual(before);
  });

  it("refuses the native text index when the collection has another one", async () => {
    const database = newDatabase(), store = vectors(database);
    await store.insert([{ text: "text", format: "text", metadata: {} }]);
    await database.collection(COLLECTION).createIndex({ content: "text" }, { name: "mine" });
    await expect(store.searchNative("text")).rejects.toMatchObject({
      name: "BeavoryRagError", code: "InvalidConfiguration", message: expect.stringContaining(`"${COLLECTION}"`),
    });
  });

  it("refuses vectors without the row of their collection, though the database holds other vectors of Beavory", async () => {
    const database = newDatabase();
    await vectors(database).insert([{ text: "text", format: "text", metadata: {} }]);
    await database.collection("vector_collections").deleteMany({});
    const before = await contentOf(database);
    await expect(open.vector(database)).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining(`"${COLLECTION}"`) });
    expect(await contentOf(database)).toEqual(before);
  });

  it("leaves other collections of the application alone", async () => {
    const database = newDatabase();
    await database.collection<{ _id: number }>("posts").insertOne({ _id: 7 });
    for (const kind of KINDS) await open[kind](database);
    expect(await database.collection("posts").find().toArray()).toEqual([{ _id: 7 }]);
    expect(await database.collection("posts").indexes()).toHaveLength(1);
  });

  it.each([["state", "graph", "evals", "vector"], ["evals", "graph", "vector", "state"], ["vector", "state", "evals", "graph"]] as const)(
    "opens %s, %s, %s and %s storage in one database, again and again, with one marker each", async (...kinds) => {
      const database = newDatabase();
      for (const kind of [...kinds, ...kinds]) await open[kind](database);
      expect(await database.collection("schema").find().sort({ _id: 1 }).toArray()).toEqual(
        ["evals", "graph", "state", "vectors"].map((_id) => ({ _id, owner: "beavory", version: 1 })));
    });

  it("does not take the application's documents for its own because another kind is stored there", async () => {
    const database = newDatabase();
    await open.graph(database);
    await insert("sessions", { username: "kept" })(database);
    await expect(open.state(database)).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining(`"sessions"`) });
  });

  it.each(["state", "graph", "evals", "vector"] as const)("refuses %s storage of an unsupported version and changes nothing", async (kind) => {
    const database = newDatabase();
    await open[kind](database);
    await database.collection("schema").updateMany({}, { $set: { version: 99 } });
    const before = await contentOf(database);
    await expect(open[kind](database)).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining("version") });
    expect(await contentOf(database)).toEqual(before);
  });
});
