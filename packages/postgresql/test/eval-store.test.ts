import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { aggregateUsage } from "@beavory/core";
import type { CreateEvalExperiment, EvalStore, SaveEvalResult } from "@beavory/evals";
import { evalStoreConformance } from "@beavory/evals/testing";
import { createPostgresqlEvalStore } from "../src/eval-store.js";
import type { Pool } from "pg";
import { connectionString, interceptPool, testDatabase } from "./database-fixture.js";

const { newPool, newSchema } = testDatabase();
const open = (schema = newSchema(), options?: string) => createPostgresqlEvalStore({ pool: newPool(options ? { options } : {}), schema });
const start = (datasetId: string, cases: number): CreateEvalExperiment => ({
  datasetId, agentId: "support", scope: {}, model: { providerId: "mock", modelId: "test" }, modelOptions: {}, instructions: { sections: [] }, tools: [], realTools: [],
  agentDigest: "digest", scorers: [], repeat: 1, caseIds: Array.from({ length: cases }, (_, index) => `case-${index}`),
});
const started = async (store: EvalStore, cases: number) => store.createExperiment(start((await store.createDataset({ agentId: "support" })).id, cases));
const passed: SaveEvalResult = {
  caseId: "case-0", repetition: 0, status: "passed", case: { input: "hi", context: null, toolResults: [], approvals: [], expected: {}, metadata: null }, text: "hello", output: null,
  messages: [], tools: [], checks: [], scores: [], waitingFor: [], usage: aggregateUsage([]), judgeUsage: aggregateUsage([]), durationMs: 5, error: null,
};

/** 3000 more rows like the only one, with a body that PostgreSQL stores apart. */
async function copies(pool: Pool, table: string, columns: string): Promise<void> {
  const { rows } = await pool.query(`SELECT column_name AS name FROM information_schema.columns WHERE format('%I.%I',table_schema,table_name)=$1 OR format('"%s".%s',table_schema,table_name)=$1`, [table]);
  const others = rows.map((row) => row.name as string).filter((name) => name !== "id" && name !== "body");
  expect(others).toEqual(expect.arrayContaining(columns.split(",")));
  await pool.query(`INSERT INTO ${table}(id,body,${others.join()}) SELECT 'copy-'||n,body||jsonb_build_object('fill',(SELECT string_agg(md5(n::text||i),'') FROM generate_series(1,100) i)),${others.join()} FROM ${table},generate_series(1,3000) n`);
  await pool.query(`ANALYZE ${table}`);
}

describe.skipIf(!connectionString)("PostgreSQL eval store (requires BEAVORY_TEST_POSTGRES_URL)", () => {
  evalStoreConformance("postgresql eval store", () => open());

  it("sends and reads as much for a result of a long experiment as for one of a short experiment, in one transaction", async () => {
    const sent: { sql: string; bytes: number }[] = [];
    const pool = interceptPool(newPool(), async (send, sql, values) => {
      const answer = await send();
      sent.push({ sql, bytes: JSON.stringify([values, answer.rows]).length });
      return answer;
    });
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

  it("reads only a page of a long experiment, with and without a scope", async () => {
    const schema = newSchema(), pool = newPool(), scope = { tenant: "a" }, lists: { sql: string; values: unknown[] }[] = [];
    const store = await createPostgresqlEvalStore({
      schema, pool: interceptPool(pool, (send, sql, values) => { if (sql.includes("ORDER BY")) lists.push({ sql, values: values! }); return send(); }),
    });
    const { id: datasetId } = await store.createDataset({ id: "d", agentId: "support", scope });
    await store.createCase({ id: "c", datasetId, input: "x" });
    const { id, version } = await store.createExperiment({ ...start(datasetId, 1), id: "e", scope });
    await store.saveResult(id, version, passed, null);
    for (const [table, columns] of [["eval_cases", "dataset_id"], ["eval_experiments", "dataset_id"], ["eval_results", "experiment_id,status"]])
      await copies(pool, `"${schema}".${table}`, columns!);
    lists.length = 0;
    for (const query of [{}, { scope }]) {
      await store.listCases({ datasetId, ...query });
      await store.listExperiments({ datasetId, ...query });
      await store.listResults({ experimentId: id, ...query });
      await store.listResults({ experimentId: id, status: "passed", ...query });
    }
    expect(lists).toHaveLength(8);
    for (const { sql, values } of lists) {
      const { rows } = await pool.query("EXPLAIN (ANALYZE, FORMAT JSON) " + sql, values), plan = JSON.stringify(rows[0]["QUERY PLAN"]);
      expect(plan, sql).not.toContain('"Sort"');
      expect(plan, sql).toContain('"Index Scan"');
    }
  });

  it("does not make one new case wait for another", async () => {
    let first = true, second!: Promise<unknown>;
    const pool = interceptPool(newPool({ max: 2 }), async (send, sql) => {
      if (first && /INSERT INTO \S*eval_cases/.test(sql)) {
        first = false;
        await (second = store.createCase({ datasetId: "d", input: "second" }));
      }
      return send();
    });
    const store: EvalStore = await createPostgresqlEvalStore({ pool, schema: newSchema() });
    await store.createDataset({ id: "d", agentId: "support" });
    await store.createCase({ datasetId: "d", input: "first" });
    expect((await store.listCases({ datasetId: "d" })).items.map(({ input }) => input).sort()).toEqual(["first", "second"]);
  });

  it("refuses an id that no index can hold", async () => {
    const id = Array.from({ length: 2000 }, () => randomUUID()).join(""), store = await open();
    await store.createDataset({ id: "d", agentId: "support" });
    for (const make of [() => store.createDataset({ id, agentId: "support" }), () => store.createCase({ id, datasetId: "d", input: "x" }), () => store.createExperiment({ ...start("d", 1), id })])
      await expect(make()).rejects.toMatchObject({ code: "InvalidData" });
  });

  it("schemas isolate eval stores, and a reopened store sees what was stored", async () => {
    const schema = newSchema();
    const made = await (await open(schema)).createDataset({ id: "d", agentId: "support" });
    expect(await (await open()).getDataset("d")).toBeNull();
    expect(await (await open(schema)).getDataset("d")).toEqual(made);
  });
});
