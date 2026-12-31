import type Database from "libsql";
import { createHash } from "node:crypto";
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
const open = {
  state: (database: Database.Database, namespace?: string): Promise<unknown> => createLibsqlBackend({ database, namespace }),
  graph: (database: Database.Database, namespace?: string): Promise<unknown> => createLibsqlGraphStore({ database, namespace }),
  evals: (database: Database.Database, namespace?: string): Promise<unknown> => createLibsqlEvalStore({ database, namespace }),
  vector: async (database: Database.Database, namespace?: string): Promise<unknown> => new LibsqlVectorStore({ database, namespace, embedding }),
};
type Kind = keyof typeof open;
/** Every object of the database, with the rows of the tables and views. */
const contentOf = (database: Database.Database) =>
  (database.prepare("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all() as { type: string; name: string }[])
    .map((object) => ({ ...object, rows: object.type === "index" ? null : database.prepare(`SELECT * FROM "${object.name}"`).all() }));

it.each<[Kind, string, string]>([
  ["state", "sessions", "CREATE TABLE sessions(id INTEGER PRIMARY KEY,user TEXT); INSERT INTO sessions VALUES(1,'kept')"],
  ["state", "Sessions", "CREATE TABLE Sessions(id INTEGER PRIMARY KEY,user TEXT)"],
  ["state", "schema", "CREATE TABLE schema(id INTEGER PRIMARY KEY,name TEXT)"],
  // The right names with another type, and the right columns with one more.
  ["state", "leases", "CREATE TABLE leases(thread_id TEXT,owner_token TEXT,fencing_token TEXT,expires_at INTEGER)"],
  ["state", "leases", "CREATE TABLE leases(thread_id TEXT,owner_token TEXT,fencing_token INTEGER,expires_at INTEGER,late AS (expires_at))"],
  // Exactly Beavory's columns, but without the other tables Beavory creates with them.
  ["state", "schema", "CREATE TABLE schema(id INTEGER PRIMARY KEY,version INTEGER NOT NULL)"],
  ["state", "schema", "CREATE TABLE schema(id INTEGER PRIMARY KEY,version INTEGER NOT NULL); INSERT INTO schema VALUES(1,1)"],
  ["state", "schema", "CREATE TABLE schema(id INTEGER PRIMARY KEY,version INTEGER NOT NULL); INSERT INTO schema VALUES(5,9)"],
  ["state", "schema", "CREATE TABLE schema(id INTEGER,version INTEGER)"],
  ["graph", "graph_steps", "CREATE TABLE graph_steps(graph_id TEXT,run_id TEXT,step_index INTEGER,body TEXT); INSERT INTO graph_steps VALUES('g','r',0,'{}')"],
  ["vector", "vector_models", "CREATE TABLE vector_models(name TEXT PRIMARY KEY,model TEXT NOT NULL); INSERT INTO vector_models VALUES('mine','kept')"],
  ["state", "messages", "CREATE VIEW messages AS SELECT 1 AS id"],
  ["state", "records", "CREATE TEMP TABLE records(id TEXT)"],
  ["state", "threads", "CREATE TABLE posts(id TEXT); CREATE INDEX threads ON posts(id)"],
  ["state", "threads_page", "CREATE TABLE threads_page(id TEXT)"],
  ["state", "threads_page", "CREATE TABLE posts(id TEXT); CREATE INDEX threads_page ON posts(id)"],
  ["graph", "graph_runs", "CREATE TABLE graph_runs(id INTEGER PRIMARY KEY)"],
  ["graph", "graph_runs_status", "CREATE VIEW graph_runs_status AS SELECT 1 AS id"],
  ["evals", "eval_cases", "CREATE TABLE eval_cases(id INTEGER PRIMARY KEY)"],
  ["evals", "eval_results_page", "CREATE VIEW eval_results_page AS SELECT 1 AS id"],
  ["vector", "vectors", "CREATE TABLE vectors(id INTEGER PRIMARY KEY)"],
  ["vector", "vector_models", "CREATE TABLE posts(id TEXT); CREATE INDEX vector_models ON posts(id)"],
])("refuses to open %s storage when the application holds %s", async (kind, name, sql) => {
  const database = createTestDatabase(":memory:");
  database.exec(sql);
  const before = contentOf(database);
  const error = await open[kind](database).then(() => null, (error) => error);
  expect(error).toMatchObject({ name: kind === "vector" ? "BeavoryRagError" : "BeavoryError", code: "InvalidConfiguration" });
  expect(error.message).toContain(`"${name}"`);
  expect(error.message).toContain("namespace");
  expect(contentOf(database)).toEqual(before);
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

it.each([["state", "graph", "evals", "vector"], ["evals", "graph", "vector", "state"], ["vector", "state", "evals", "graph"]] as const)(
  "opens %s, %s, %s and %s storage in one database, again and again", async (...kinds) => {
    const database = createTestDatabase(":memory:");
    // Tables of the old layout are not Beavory's any more.
    database.exec("CREATE TABLE beavory_threads(id TEXT); INSERT INTO beavory_threads VALUES('old')");
    for (const kind of [...kinds, ...kinds]) await open[kind](database);
    expect(database.prepare("SELECT id FROM beavory_threads").all()).toEqual([{ id: "old" }]);
  });

it("refuses a database that lost one of the tables Beavory creates together", async () => {
  const database = createTestDatabase(":memory:");
  await open.state(database);
  database.exec("DROP TABLE records");
  const before = contentOf(database);
  await expect(open.state(database)).rejects.toThrow(/"records"/);
  expect(contentOf(database)).toEqual(before);
});

const VECTORS = "vector_data_" + createHash("sha256").update("default").digest("hex");
const takenCollections: [string, string][] = [
  ["another table", `CREATE TABLE ${VECTORS}(id TEXT); INSERT INTO ${VECTORS} VALUES('kept')`],
  ["another table in upper case", `CREATE TABLE ${VECTORS.toUpperCase()}(id TEXT)`],
  ["a table with the right columns and no index", `CREATE TABLE ${VECTORS}(record_sequence INTEGER PRIMARY KEY,embedding F32_BLOB(2))`],
  ["a view", `CREATE VIEW ${VECTORS} AS SELECT 1 AS id`],
  ["an index", `CREATE TABLE posts(id TEXT); CREATE INDEX ${VECTORS} ON posts(id)`],
  ["a table under the index's name", `CREATE TABLE ${VECTORS}_idx(id TEXT)`],
  ["a table under a name libSQL needs for the index", `CREATE TABLE ${VECTORS}_idx_shadow(id TEXT)`],
];
const takenText: [string, string][] = [
  ["a plain table under the text table's name", `CREATE TABLE ${VECTORS}_fts(text TEXT)`],
  ["the same in upper case", `CREATE TABLE ${VECTORS.toUpperCase()}_FTS(text TEXT)`],
  ["a view under the text table's name", `CREATE VIEW ${VECTORS}_fts AS SELECT 'kept' AS text`],
  ["an index under the text table's name", `CREATE TABLE posts(id TEXT); CREATE INDEX ${VECTORS}_fts ON posts(id)`],
  ["a table under a name FTS5 needs", `CREATE TABLE ${VECTORS}_fts_data(id TEXT)`],
];
const taken = { name: "BeavoryRagError", code: "InvalidConfiguration", message: expect.stringMatching(/"vector_data_.*namespace/i) };

it.each([...takenCollections, ...takenText])("refuses to open a collection when the application holds %s", async (_name, sql) => {
  const database = createTestDatabase(":memory:");
  database.exec(sql);
  const before = contentOf(database);
  await expect(open.vector(database)).rejects.toMatchObject(taken);
  expect(contentOf(database)).toEqual(before);
});

it.each(takenCollections)("refuses the first insert when the application took the name since opening with %s", async (_name, sql) => {
  const database = createTestDatabase(":memory:");
  const store = new LibsqlVectorStore({ database, embedding });
  database.exec(sql);
  const before = contentOf(database);
  await expect(store.insert([{ text: "text", format: "text", metadata: {} }])).rejects.toMatchObject(taken);
  expect(contentOf(database)).toEqual(before);
});
