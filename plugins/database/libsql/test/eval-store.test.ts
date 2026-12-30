import { mkdtemp } from "node:fs/promises";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { Agent, aggregateUsage, createTool } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { Evals, type EvalStore, type SaveEvalResult } from "@beavory/evals";
import { evalStoreConformance } from "@beavory/evals/testing";
import { z } from "zod";
import { removeSqliteTestDirectory as rm } from "../../../../tests/helpers/sqlite-cleanup.js";
import { createLibsqlEvalStore } from "../src/eval-store.js";
import { LibsqlStorage } from "../src/index.js";
import { createTestDatabase } from "./database-fixture.js";

evalStoreConformance("libsql eval store", () => createLibsqlEvalStore({ database: createTestDatabase(":memory:") }));

async function testFile() {
  const directory = await mkdtemp(join(tmpdir(), "beavory-evals-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return join(directory, "evals.db");
}
const started = async (store: EvalStore, cases: number) => {
  const { id } = await store.createDataset({ agentId: "support" });
  return store.createExperiment({
    datasetId: id, agentId: "support", scope: {}, model: { providerId: "mock", modelId: "test" }, modelOptions: {}, instructions: { sections: [] }, tools: [], realTools: [],
    agentDigest: "digest", scorers: [], repeat: 1, caseIds: Array.from({ length: cases }, (_, index) => `case-${index}`),
  });
};
const passed: SaveEvalResult = {
  caseId: "case-0", repetition: 0, status: "passed", case: { input: "hi", context: null, toolResults: [], approvals: [], expected: {}, metadata: null }, text: "hello", output: null,
  messages: [], tools: [], checks: [], scores: [], waitingFor: [], usage: aggregateUsage([]), judgeUsage: aggregateUsage([]), durationMs: 5, error: null,
};

it("answers and continues a waiting experiment after a restart, without paying for a model call again", async () => {
  const filename = await testFile();
  const refund = createTool({ name: "refund", description: "Refund", inputSchema: z.object({ order: z.number() }), execute: (): string => { throw new Error("must not run"); } });
  const model = new MockModel([{ toolCalls: [{ name: "refund", input: { order: 1 } }] }, { text: "Refunded" }]);
  const agent = new Agent({ id: "restarted", model, tools: { refund } });
  const first = createTestDatabase(filename), before = new Evals({ storage: new LibsqlStorage({ database: first }), agents: [agent] });
  await before.datasets.create({ id: "d", agentId: agent.id });
  await before.cases.create({ datasetId: "d", input: "Refund 1" });
  const { id } = await before.experiments.run({ datasetId: "d" });
  await before.close();
  first.close();
  const evals = new Evals({ storage: new LibsqlStorage({ database: createTestDatabase(filename) }), agents: [agent] });
  const [waiting] = (await evals.experiments.results(id)).items;
  expect(waiting).toMatchObject({ status: "waiting" });
  await evals.experiments.answer(id, { resultId: waiting!.id, answers: [{ tool: "refund", arguments: { order: 1 }, output: "done" }] });
  await expect.poll(async () => (await evals.experiments.get(id))?.status).toBe("completed");
  expect((await evals.experiments.results(id)).items).toMatchObject([{ status: "passed", text: "Refunded" }]);
  expect(model.calls).toHaveLength(2);
});

it("writes as much for a result of a long experiment as for one of a short experiment", async () => {
  const filename = await testFile(), database = createTestDatabase(filename), store = await createLibsqlEvalStore({ database });
  const written = async (cases: number) => {
    const { id, version } = await started(store, cases);
    database.pragma("wal_checkpoint(TRUNCATE)");
    await store.saveResult(id, version, passed, null);
    return statSync(filename + "-wal").size;
  };
  const short = await written(1), long = await written(5000);
  expect(short).toBeGreaterThan(0);
  expect(long).toBeLessThan(short * 1.5);
});

it("lists with an index", async () => {
  const database = createTestDatabase(":memory:");
  await createLibsqlEvalStore({ database });
  for (const [table, where] of [["eval_datasets", "agent_id=?"], ["eval_cases", "dataset_id=?"], ["eval_experiments", "dataset_id=?"], ["eval_results", "experiment_id=?"], ["eval_results", "experiment_id=? AND status=?"]] as const) {
    const plan = database.prepare(`EXPLAIN QUERY PLAN SELECT body FROM ${table} WHERE ${where} ORDER BY created_at,id`).all(...where.split("AND").map(() => "x")) as { detail: string }[];
    expect(plan.map(({ detail }) => detail).join()).toMatch(/^SEARCH \S+ USING INDEX \S+/);
    expect(plan.map(({ detail }) => detail).join()).not.toContain("TEMP B-TREE");
  }
});

it("namespaces isolate eval stores", async () => {
  const database = createTestDatabase(":memory:");
  const a = await createLibsqlEvalStore({ database, namespace: "a" }), b = await createLibsqlEvalStore({ database, namespace: "b" });
  await a.createDataset({ id: "d", agentId: "support" });
  expect(await b.getDataset("d")).toBeNull();
});

it("rejects a non-libsql database", async () => {
  await expect(createLibsqlEvalStore({ database: {} as never })).rejects.toMatchObject({ code: "InvalidConfiguration" });
});
