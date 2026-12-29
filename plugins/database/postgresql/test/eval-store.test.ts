import { describe, expect, it } from "vitest";
import { aggregateUsage } from "@beavory/core";
import type { EvalStore, SaveEvalResult } from "@beavory/evals";
import { evalStoreConformance } from "@beavory/evals/testing";
import { createPostgresqlEvalStore } from "../src/evals.js";
import { connectionString, interceptPool, testDatabase } from "./database-fixture.js";

const { newPool, newSchema } = testDatabase();
const open = (schema = newSchema(), options?: string) => createPostgresqlEvalStore({ pool: newPool(options ? { options } : {}), schema });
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

describe.skipIf(!connectionString)("PostgreSQL eval store (requires BEAVORY_TEST_POSTGRES_URL)", () => {
  evalStoreConformance("postgresql eval store", () => open());

  it("sends as much for a result of a long experiment as for one of a short experiment, in one transaction", async () => {
    const sent: { sql: string; bytes: number }[] = [];
    const pool = interceptPool(newPool(), (send, sql, values) => { sent.push({ sql, bytes: JSON.stringify(values ?? []).length }); return send(); });
    const store = await createPostgresqlEvalStore({ pool, schema: newSchema() });
    const written = async (cases: number) => {
      const { id, version } = await started(store, cases);
      sent.length = 0;
      await store.saveResult(id, version, passed, null);
      expect(sent.filter(({ sql }) => sql.startsWith("BEGIN"))).toHaveLength(1);
      expect(sent.filter(({ sql }) => /^\s*(INSERT|UPDATE|DELETE)/.test(sql))).toHaveLength(2);
      return sent.reduce((total, { bytes }) => total + bytes, 0);
    };
    expect(await written(5000)).toBeLessThan(await written(1) * 1.5);
  });

  it("lets one of several claims win when the server defaults to REPEATABLE READ", async () => {
    const store = await open(undefined, "-c default_transaction_isolation=repeatable\\ read"), { id, version } = await started(store, 1);
    const waiting = await store.finishExperiment(id, version, { status: "waiting" });
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => store.claimExperiment(id, waiting.version)));
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    for (const result of results) if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "EvalConflict" });
  });

  it("has an index for each list", async () => {
    const schema = newSchema();
    await open(schema);
    const { rows } = await newPool().query("SELECT indexdef FROM pg_indexes WHERE schemaname=$1", [schema]), indexes = rows.map((row) => row.indexdef).join("\n");
    for (const columns of ["agent_id, created_at, id", "dataset_id, created_at, id", "experiment_id, created_at, id", "experiment_id, status, created_at, id"]) expect(indexes).toContain(`(${columns})`);
  });

  it("schemas isolate eval stores, and a reopened store sees what was stored", async () => {
    const schema = newSchema();
    const made = await (await open(schema)).createDataset({ id: "d", agentId: "support" });
    expect(await (await open()).getDataset("d")).toBeNull();
    expect(await (await open(schema)).getDataset("d")).toEqual(made);
  });
});
