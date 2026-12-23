import type Database from "libsql";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { removeSqliteTestDirectory } from "../../../../tests/helpers/sqlite-cleanup.js";
import { createTestDatabase } from "./database-fixture.js";
import { createLibsqlBackend } from "../src/index.js";
import { createLibsqlGraphStore } from "../src/graph.js";
import { LibsqlVectorStore } from "../src/vector.js";

const embedding = {
  ref: { providerId: "fixture", modelId: "model" },
  embedDocuments: async (input: readonly unknown[]) => input.map(() => [1, 0]),
  embedQuery: async () => [1, 0],
};
const open = {
  state: (database: Database.Database, namespace?: string): Promise<unknown> => createLibsqlBackend({ database, namespace }),
  graph: (database: Database.Database, namespace?: string): Promise<unknown> => createLibsqlGraphStore({ database, namespace }),
  vector: async (database: Database.Database, namespace?: string): Promise<unknown> => new LibsqlVectorStore({ database, namespace, embedding }),
};
type Kind = keyof typeof open;
const schemaOf = (database: Database.Database) => database.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY name").all();

it.each<[Kind, string, string]>([
  ["state", "sessions", "CREATE TABLE sessions(id INTEGER PRIMARY KEY,user TEXT); INSERT INTO sessions VALUES(1,'kept')"],
  ["state", "Sessions", "CREATE TABLE Sessions(id INTEGER PRIMARY KEY,user TEXT)"],
  ["state", "schema", "CREATE TABLE schema(id INTEGER PRIMARY KEY,name TEXT)"],
  // The right names with another type, and the right columns with one more.
  ["state", "leases", "CREATE TABLE leases(thread_id TEXT,owner_token TEXT,fencing_token TEXT,expires_at INTEGER)"],
  ["state", "leases", "CREATE TABLE leases(thread_id TEXT,owner_token TEXT,fencing_token INTEGER,expires_at INTEGER,late AS (expires_at))"],
  ["state", "messages", "CREATE VIEW messages AS SELECT 1 AS id"],
  ["state", "records", "CREATE TEMP TABLE records(id TEXT)"],
  ["state", "threads", "CREATE TABLE posts(id TEXT); CREATE INDEX threads ON posts(id)"],
  ["state", "threads_page", "CREATE TABLE threads_page(id TEXT)"],
  ["state", "threads_page", "CREATE TABLE posts(id TEXT); CREATE INDEX threads_page ON posts(id)"],
  ["graph", "graph_runs", "CREATE TABLE graph_runs(id INTEGER PRIMARY KEY)"],
  ["graph", "graph_runs_status", "CREATE VIEW graph_runs_status AS SELECT 1 AS id"],
  ["vector", "vectors", "CREATE TABLE vectors(id INTEGER PRIMARY KEY)"],
  ["vector", "vector_models", "CREATE TABLE posts(id TEXT); CREATE INDEX vector_models ON posts(id)"],
])("refuses to open %s storage when the application holds %s", async (kind, name, sql) => {
  const database = createTestDatabase(":memory:");
  database.exec(sql);
  const before = schemaOf(database);
  const error = await open[kind](database).then(() => null, (error) => error);
  expect(error).toMatchObject({ name: kind === "vector" ? "TessarRagError" : "TessarError", code: "InvalidConfiguration" });
  expect(error.message).toContain(`"${name}"`);
  expect(error.message).toContain("namespace");
  expect(schemaOf(database)).toEqual(before);
  await open[kind](database, "app");
  await open[kind](database, "app");
});

it("leaves the rows of the application's table and names the prefixed table when a namespace is taken too", async () => {
  const database = createTestDatabase(":memory:");
  database.exec("CREATE TABLE sessions(id INTEGER PRIMARY KEY); INSERT INTO sessions VALUES(7); CREATE TABLE app_sessions(id INTEGER PRIMARY KEY)");
  await expect(createLibsqlBackend({ database, namespace: "app" })).rejects.toThrow('"app_sessions"');
  await createLibsqlBackend({ database, namespace: "other" });
  expect(database.prepare("SELECT id FROM sessions").all()).toEqual([{ id: 7 }]);
});

it.each([["state", "graph", "vector"], ["graph", "vector", "state"], ["vector", "state", "graph"]] as const)(
  "opens %s, %s and %s storage in one database, again and again", async (...kinds) => {
    const database = createTestDatabase(":memory:");
    // Tables of the old layout are not Tessar's any more.
    database.exec("CREATE TABLE tessar_threads(id TEXT); INSERT INTO tessar_threads VALUES('old')");
    for (const kind of [...kinds, ...kinds]) await open[kind](database);
    expect(database.prepare("SELECT id FROM tessar_threads").all()).toEqual([{ id: "old" }]);
  });

it.each(["state", "graph", "vector"] as const)("lets two connections open an empty database for %s storage at once", async (kind) => {
  const directory = await mkdtemp(join(tmpdir(), "tessar-open-"));
  onTestFinished(() => removeSqliteTestDirectory(directory));
  const filename = join(directory, "state.db");
  await Promise.all([open[kind](createTestDatabase(filename)), open[kind](createTestDatabase(filename))]);
});
