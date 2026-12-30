import type Database from "libsql";
import { expect, it } from "vitest";
import { createTestDatabase } from "./database-fixture.js";
import { createLibsqlBackend } from "../src/backend.js";
import { createLibsqlEvalStore } from "../src/eval-store.js";
import { createLibsqlGraphStore } from "../src/graph-store.js";
import { LibsqlVectorStore } from "../src/vector.js";

const embedding = {
  ref: { providerId: "fixture", modelId: "model" },
  embedDocuments: async (input: readonly unknown[]) => input.map(() => [1, 0]),
  embedQuery: async () => [1, 0],
};

/** Every table and index in the database, except those SQLite and libSQL keep for themselves. */
const names = (database: Database.Database) => (database.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view','index')").all() as { name: string }[])
  .map((row) => row.name).filter((name) => !/^(sqlite|libsql)_/.test(name)).sort();

async function openAll(database: Database.Database, namespace?: string) {
  await createLibsqlBackend({ database, namespace });
  await createLibsqlEvalStore({ database, namespace });
  await createLibsqlGraphStore({ database, namespace });
  await new LibsqlVectorStore({ database, namespace, embedding }).insert([{ text: "text", format: "text", metadata: {} }]);
}

it("names tables and indexes without a beavory prefix, with and without a namespace", async () => {
  const plain = createTestDatabase(":memory:"), named = createTestDatabase(":memory:");
  await openAll(plain);
  await openAll(named, "app");
  expect(names(plain)).toEqual(expect.arrayContaining(["sessions", "sessions_page", "eval_cases", "graph_runs", "graph_steps", "vectors", "vector_models"]));
  expect(names(plain).filter((name) => /beavory/i.test(name))).toEqual([]);
  expect(names(named)).toEqual(names(plain).map((name) => "app_" + name));
});

it("cannot name one object from two namespaces", async () => {
  const database = createTestDatabase(":memory:");
  await openAll(database);
  // `a_` + `b_c` equals `a_b_` + `c` only when both `b_c` and `c` are names.
  const all = names(database);
  expect(all.filter((name) => all.some((other) => name.endsWith("_" + other)))).toEqual([]);
});
