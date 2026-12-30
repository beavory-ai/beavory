import type Libsql from "libsql";
import { z } from "zod";
import { createTestDatabase } from "./database-fixture.js";
import { removeSqliteTestDirectory as rm } from "../../../../tests/helpers/sqlite-cleanup.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { END, Graph, defineNodeInterruption, last, type GraphRun } from "@beavory/graph";
import { graphStoreConformance } from "@beavory/graph/testing";
import { createLibsqlGraphStore } from "../src/graph-store.js";
import { LibsqlStorage } from "../src/index.js";

graphStoreConformance("libsql graph store", () => createLibsqlGraphStore({ database: createTestDatabase(":memory:") }));

it("reads graph steps from the snapshot used for the scoped run lookup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "beavory-graph-snapshot-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const filename = join(directory, "graph.db");
  const database = createTestDatabase(filename);
  const writer = await createLibsqlGraphStore({ database: createTestDatabase(filename) });
  const run = await writer.create({ graphId: "g", scope: { userId: "reader" }, input: null });
  const prepare = database.prepare.bind(database);
  let write: Promise<GraphRun> | undefined;
  const spy = vi.spyOn(database, "prepare").mockImplementation((sql) => {
    if (sql.includes("FROM graph_steps"))
      write ??= writer.step(run.graphId, run.runId, run.version, { index: 0, nodes: [], updates: {}, state: {} });
    return prepare(sql);
  });
  try {
    const reader = await createLibsqlGraphStore({ database });
    const page = await reader.steps(run.graphId, run.runId, { scope: run.scope });
    expect((await write)?.version).toBe(run.version + 1);
    expect(page.items).toEqual([]);
  } finally { spy.mockRestore(); }
});

const approval = defineNodeInterruption({
  id: "approve", version: 1,
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});
const approvalGraph = (database: Libsql.Database) => new Graph({ id: "approval", storage: new LibsqlStorage({ database }), state: { approved: last(z.boolean().optional()) } })
  .node("ask", (_state, ctx) => ctx.suspend(approval)).edge("ask", END).interruption(approval).start("ask");

it("persists runs across reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "beavory-graph-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const filename = join(directory, "graph.db");
  const first = createTestDatabase(filename);
  const { runId } = await approvalGraph(first).run({});
  first.close();
  const second = createTestDatabase(filename), reopened = await createLibsqlGraphStore({ database: second });
  expect(await reopened.get("approval", runId)).toMatchObject({ status: "suspended" });
  await approvalGraph(second).run({ resume: { runId, answers: [{ interrupt: { id: "0:ask", definitionId: "approve" }, value: { ok: true } }] } });
  expect(await reopened.get("approval", runId)).toMatchObject({ status: "completed", state: { approved: true } });
});

it("listing runs by status uses an index", async () => {
  const database = createTestDatabase(":memory:");
  await createLibsqlGraphStore({ database });
  const plan = database.prepare("EXPLAIN QUERY PLAN SELECT body FROM graph_runs WHERE graph_id=? AND status=? ORDER BY created_at DESC,run_id DESC").all("g", "suspended") as { detail: string }[];
  expect(plan.map((row) => row.detail).join("\n")).toMatch(/USING (COVERING )?INDEX \S*status/);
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
