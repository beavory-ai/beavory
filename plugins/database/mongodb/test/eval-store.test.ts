import { describe, expect, it } from "vitest";
import { aggregateUsage } from "@beavory/core";
import type { EvalStore, SaveEvalResult } from "@beavory/evals";
import { evalStoreConformance } from "@beavory/evals/testing";
import { createMongoDBEvalStore } from "../src/evals.js";
import { TEST_TIMEOUT_MS, testDatabase, uri } from "./database-fixture.js";

const { newClient, newDatabase, newName } = testDatabase();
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

describe.skipIf(!uri)("MongoDB eval store (requires BEAVORY_TEST_MONGODB_URL)", { timeout: TEST_TIMEOUT_MS }, () => {
  evalStoreConformance("mongodb eval store", () => createMongoDBEvalStore({ database: newDatabase() }));

  it("sends as much for a result of a long experiment as for one of a short experiment, in one commit", async () => {
    const client = newClient({ monitorCommands: true }), store = await createMongoDBEvalStore({ database: client.db(newName()) });
    const sent: { name: string; bytes: number }[] = [];
    client.on("commandStarted", ({ commandName, command }) => { sent.push({ name: commandName, bytes: JSON.stringify([command.updates, command.documents]).length }); });
    const written = async (cases: number) => {
      const { id, version } = await started(store, cases);
      sent.length = 0;
      await store.saveResult(id, version, passed, null);
      expect(sent.filter(({ name }) => name === "commitTransaction")).toHaveLength(1);
      expect(sent.filter(({ name }) => name === "insert" || name === "update")).toHaveLength(2);
      return sent.reduce((total, { bytes }) => total + bytes, 0);
    };
    expect(await written(5000)).toBeLessThan(await written(1) * 1.5);
  });

  it("has an index for each list", async () => {
    const database = newDatabase();
    await createMongoDBEvalStore({ database });
    const keys = (await Promise.all(["datasets", "cases", "experiments", "results"].map((name) => database.collection("eval_" + name).indexes()))).flat().map(({ key }) => Object.keys(key).join());
    expect(keys).toEqual(expect.arrayContaining(["agentId,sortDate,_id", "datasetId,sortDate,_id", "experimentId,sortDate,_id", "experimentId,status,sortDate,_id"]));
  });

  it("namespaces isolate eval stores, and a reopened store sees what was stored", async () => {
    const database = newDatabase();
    const made = await (await createMongoDBEvalStore({ database, namespace: "a" })).createDataset({ id: "d", agentId: "support" });
    expect(await (await createMongoDBEvalStore({ database, namespace: "b" })).getDataset("d")).toBeNull();
    expect(await (await createMongoDBEvalStore({ database, namespace: "a" })).getDataset("d")).toEqual(made);
  });
});
