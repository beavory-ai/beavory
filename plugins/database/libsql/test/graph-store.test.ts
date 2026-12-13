import { createTestDatabase } from "./database-fixture.js";
import { removeSqliteTestDirectory as rm } from "../../../../tests/helpers/sqlite-cleanup.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { END, Graph, defineNodeInterruption, last, resumeGraph, runGraph } from "@tessar/graph";
import { graphStoreConformance } from "@tessar/graph/testing";
import { createLibsqlGraphStore } from "../src/graph.js";

graphStoreConformance("libsql graph store", () => createLibsqlGraphStore({ database: createTestDatabase(":memory:") }));

const approval = defineNodeInterruption({
  id: "approve", version: 1,
  response: { jsonSchema: { type: "object" }, parse: (value) => value as { ok: boolean } },
  resolve: (answer: { ok: boolean }) => ({ approved: answer.ok }),
});
const graph = new Graph({ id: "approval", state: { approved: last<boolean>() } })
  .node("ask", (_state, ctx) => ctx.suspend(approval, {})).edge("ask", END).interruption(approval).start("ask");

it("persists runs across reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tessar-graph-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const filename = join(directory, "graph.db");
  let runId = "";
  for await (const event of runGraph(await createLibsqlGraphStore({ database: createTestDatabase(filename) }), graph, {}))
    if (event.type === "run.start") runId = event.runId;
  const reopened = await createLibsqlGraphStore({ database: createTestDatabase(filename) });
  expect(await reopened.get("approval", runId)).toMatchObject({ status: "suspended" });
  for await (const _event of resumeGraph(reopened, graph, runId, { "0:ask": { ok: true } }));
  expect(await reopened.get("approval", runId)).toMatchObject({ status: "completed", state: { approved: true } });
});

it("namespaces isolate graph stores", async () => {
  const database = createTestDatabase(":memory:");
  const a = await createLibsqlGraphStore({ database, namespace: "a" });
  const b = await createLibsqlGraphStore({ database, namespace: "b" });
  const run = await a.create({ graphId: "g", input: null });
  expect(await b.get("g", run.runId)).toBeNull();
  expect((await b.list({ graphId: "g" })).items).toEqual([]);
});

it("rejects a non-libsql database", async () => {
  await expect(createLibsqlGraphStore({ database: {} as never })).rejects.toMatchObject({ code: "InvalidConfiguration" });
});
