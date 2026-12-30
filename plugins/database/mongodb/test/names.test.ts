import type { Db } from "mongodb";
import { expect, it } from "vitest";
import { createMongoDBBackend } from "../src/backend.js";
import { createMongoDBEvalStore } from "../src/eval-store.js";
import { createMongoDBGraphStore } from "../src/graph-store.js";
import { MongoDBVectorStore } from "../src/vector.js";
import { TEST_TIMEOUT_MS, testDatabase, uri } from "./database-fixture.js";

/** MongoDB's limit for `<database>.<collection>`. */
const MAX_NAMESPACE_BYTES = 255;
const MAX_DATABASE_BYTES = 63;
const { newDatabase } = testDatabase();
const embedding = {
  ref: { providerId: "fixture", modelId: "model" },
  embedDocuments: async (input: readonly unknown[]) => input.map(() => [1, 0]),
  embedQuery: async () => [1, 0],
};

async function openAll(database: Db, namespace?: string) {
  await createMongoDBBackend({ database, namespace });
  await createMongoDBEvalStore({ database, namespace });
  await createMongoDBGraphStore({ database, namespace });
  for (const collection of ["default", "x".repeat(200)]) {
    const store = new MongoDBVectorStore({ database, namespace, embedding, collection });
    await store.insert([{ text: "text", format: "text", metadata: {} }]);
    await store.searchNative("text");
  }
}
const collections = async (database: Db) => (await database.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name).sort();

it.skipIf(!uri)("names collections and indexes without a beavory prefix, with and without a namespace", async () => {
  const plain = newDatabase(), named = newDatabase(), longest = "n".repeat(63);
  await openAll(plain);
  await openAll(named, "app");
  const names = await collections(plain);
  expect(names).toEqual(expect.arrayContaining(["schema", "threads", "sessions", "eval_cases", "graph_runs", "graph_steps", "vector_collections"]));
  expect(names.filter((name) => /^v_[0-9a-f]{40}$/.test(name))).toHaveLength(2);
  const indexes = (await Promise.all(names.map((name) => plain.collection(name).indexes()))).flat().map(({ name }) => name);
  expect(indexes).toEqual(expect.arrayContaining(["sequence", "native"]));
  expect([...names, ...indexes].filter((name) => /beavory/i.test(name!))).toEqual([]);
  expect(await collections(named)).toEqual(names.map((name) => "app_" + name));
  expect(names.filter((name) => MAX_DATABASE_BYTES + 1 + Buffer.byteLength(`${longest}_${name}`) > MAX_NAMESPACE_BYTES)).toEqual([]);
  // `a_` + `b_c` equals `a_b_` + `c` only when both `b_c` and `c` are names, so two namespaces never share a collection.
  expect(names.filter((name) => names.some((other) => name.endsWith("_" + other)))).toEqual([]);
}, TEST_TIMEOUT_MS);
