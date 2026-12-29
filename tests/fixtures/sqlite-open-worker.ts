import Database from "libsql";
import { join } from "node:path";
import { once } from "node:events";
import { createLibsqlBackend } from "@beavory/libsql";
import { createLibsqlEvalStore } from "@beavory/libsql/evals";
import { createLibsqlGraphStore } from "@beavory/libsql/graph";
import { LibsqlVectorStore } from "@beavory/libsql/vector";

const embedding = {
  ref: { providerId: "fixture", modelId: "model" },
  embedDocuments: async (input: readonly unknown[]) => input.map(() => [1, 0]),
  embedQuery: async () => [1, 0],
};
const open: Record<string, (database: Database.Database) => unknown> = {
  state: (database) => createLibsqlBackend({ database }),
  graph: (database) => createLibsqlGraphStore({ database }),
  evals: (database) => createLibsqlEvalStore({ database }),
  vector: (database) => new LibsqlVectorStore({ database, embedding }),
};
const [kind, directory, count] = process.argv.slice(2) as [string, string, string];
process.stdout.write("ready");
await once(process.stdin, "data");
for (let index = 0; index < Number(count); index++) {
  const database = new Database(join(directory, `${index}.db`));
  database.exec("PRAGMA busy_timeout=10000");
  await open[kind]!(database);
  database.close();
}
process.exit(0);
