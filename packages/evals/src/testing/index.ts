import { aggregateUsage, encodeCursor, tokenMetrics, type ErrorInfo, type ModelUsage, type Page, type UsageSummary } from "@beavory/core";
import { describe, expect, it, vi } from "vitest";
import { evalBinding } from "../cursor.js";
import { EVAL_LEASE_MS, MAX_RESULT_CHARS, runScoreId } from "../store-state.js";
import type { CreateEvalExperiment, EvalStore, SaveEvalResult } from "../store.js";
import type { EvalReplay, EvalRunScore } from "../types.js";

const AGENT = "support";
const SCOPE = { tenant: "a" };
const OTHER = { scope: { tenant: "b" } };
const ERROR: ErrorInfo = { source: "application", name: "Error", code: "Boom", message: "boom", retryable: false };
const code = (value: string) => expect.objectContaining({ code: value });
const usage = (input: number): UsageSummary => aggregateUsage([{
  id: "a",
  usage: { ...Object.fromEntries(tokenMetrics.map((metric) => [metric, null])), inputTokens: input, provenance: {} } as unknown as ModelUsage,
}]);
const experiment = (datasetId: string, scope: CreateEvalExperiment["scope"] = {}): CreateEvalExperiment => ({
  datasetId, agentId: AGENT, scope, model: { providerId: "mock", modelId: "test" }, modelOptions: { temperature: 0 }, instructions: { sections: [] },
  tools: ["refund"], realTools: [], agentDigest: "digest", scorers: [{ id: "polite", min: 0.7, judge: null }], repeat: 2, caseIds: ["c1", "c2"],
});
const result = (caseId: string, status: SaveEvalResult["status"], over: Partial<SaveEvalResult> = {}): SaveEvalResult => ({
  caseId, repetition: 0, status, case: { input: "hi", context: null, toolResults: [], approvals: [], expected: {}, metadata: null }, text: "hello", output: null,
  messages: [], tools: [{ toolName: "refund", arguments: { order: 1 }, status: "succeeded", output: { ok: true }, error: null, real: false }], checks: [], scores: [], waitingFor: [],
  usage: usage(10), judgeUsage: aggregateUsage([]), durationMs: 5, error: null, ...over,
});
const runScore = (streamId: string, scorer: string | null, score: number | null, ranAt: string, over: Partial<EvalRunScore> = {}): EvalRunScore => ({
  id: runScoreId(streamId, scorer), agentId: AGENT, streamId, threadId: "t", scope: SCOPE, scorer, score, passed: null, reason: null, usage: usage(1), error: null, ranAt,
  createdAt: "2026-02-01T00:00:00.000Z", ...over,
});
const REPLAY: EvalReplay = { unusedUsage: aggregateUsage([]), models: [], tools: [{ tool: "look_up", arguments: { order: 1 }, result: { output: "found" } }] };

/** Shared behavior every EvalStore implementation must pass. */
export function evalStoreConformance(name: string, factory: () => Promise<EvalStore>): void {
  const withStore = (test: (store: EvalStore) => Promise<void>) => async () => {
    const store = await factory();
    try { await test(store); } finally { await store.close(); }
  };
  const withFakeDate = (test: (store: EvalStore) => Promise<void>) => withStore(async (store) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try { await test(store); } finally { vi.useRealTimers(); }
  });
  const started = async (store: EvalStore, scope = {}) => {
    const { id } = await store.createDataset({ agentId: AGENT, scope });
    return store.createExperiment(experiment(id, scope));
  };
  const leaseFromNow = () => new Date(Date.now() + EVAL_LEASE_MS).toISOString();
  const expireLease = () => vi.setSystemTime(Date.now() + EVAL_LEASE_MS + 1);
  /** Every item, read in pages of 2, which must have no gap and no repeat. */
  const paged = async <T extends { id: string }>(read: (page: { limit: number; cursor?: string }) => Promise<Page<T>>): Promise<string[]> => {
    const ids: string[] = [];
    for (let cursor: string | undefined; ;) {
      const page = await read({ limit: 2, cursor });
      ids.push(...page.items.map(({ id }) => id));
      if (!page.nextCursor) return ids;
      expect(page.items).toHaveLength(2);
      cursor = page.nextCursor;
    }
  };

  describe(name, () => {
    it("creates, reads, changes and deletes a dataset", withStore(async (store) => {
      const made = await store.createDataset({ id: "refunds", agentId: AGENT, scorers: ["polite"], scope: SCOPE });
      expect(made).toMatchObject({ id: "refunds", agentId: AGENT, description: null, scorers: ["polite"], scope: SCOPE });
      expect(await store.getDataset("refunds")).toEqual(made);
      const changed = await store.updateDataset("refunds", { description: "Refunds" });
      expect(changed).toMatchObject({ description: "Refunds", scorers: ["polite"], createdAt: made.createdAt });
      expect((await store.updateDataset("refunds", { description: null, scorers: [] }))).toMatchObject({ description: null, scorers: [] });
      await expect(store.createDataset({ id: "refunds", agentId: "other" })).rejects.toEqual(code("EvalConflict"));
      expect((await store.createDataset({ agentId: AGENT })).id).toEqual(expect.any(String));
      expect(await store.deleteDataset("refunds")).toBe(true);
      expect(await store.deleteDataset("refunds")).toBe(false);
      expect(await store.getDataset("refunds")).toBeNull();
      await expect(store.updateDataset("refunds", {})).rejects.toEqual(code("EvalDatasetNotFound"));
    }));

    it("creates, reads, changes, answers and deletes a case, which has its dataset's scope", withStore(async (store) => {
      await store.createDataset({ id: "refunds", agentId: AGENT, scope: SCOPE });
      const made = await store.createCase({ id: "c1", datasetId: "refunds", input: "Refund 1042", expected: { includes: ["1042"] } });
      expect(made).toMatchObject({ scope: SCOPE, input: "Refund 1042", context: null, toolResults: [], approvals: [], expected: { includes: ["1042"] }, metadata: null });
      expect(await store.getCase("c1")).toEqual(made);
      expect(await store.updateCase("c1", { context: { user: "u" }, toolResults: [{ tool: "a", arguments: {}, output: 1 }] })).toMatchObject({ input: "Refund 1042", context: { user: "u" } });
      const approval = { interruption: "approve", tool: "b", arguments: {}, value: true };
      await Promise.all([
        store.answerCase("c1", { toolResults: [{ tool: "b", anyArguments: true, error: "no" }], approvals: [] }),
        store.answerCase("c1", { toolResults: [{ tool: "c", arguments: {}, output: null }], approvals: [approval] }),
      ]);
      const answered = (await store.getCase("c1"))!;
      expect(answered.toolResults[0]!.tool).toBe("a");
      expect(answered.toolResults.map(({ tool }) => tool).sort()).toEqual(["a", "b", "c"]);
      expect(answered.approvals).toEqual([approval]);
      await expect(store.createCase({ id: "c1", datasetId: "refunds", input: "x" })).rejects.toEqual(code("EvalConflict"));
      await expect(store.createCase({ datasetId: "missing", input: "x" })).rejects.toEqual(code("EvalDatasetNotFound"));
      for (const write of [() => store.updateCase("missing", {}), () => store.answerCase("missing", { toolResults: [], approvals: [] })])
        await expect(write()).rejects.toEqual(code("EvalCaseNotFound"));
      expect(await store.deleteCase("c1")).toBe(true);
      expect(await store.deleteCase("c1")).toBe(false);
      expect(await store.getCase("c1")).toBeNull();
    }));

    it("lists datasets and experiments newest first, cases and results oldest first, in pages without gaps", withFakeDate(async (store) => {
      const tick = () => vi.setSystemTime(Date.now() + 1);
      const ids = ["d", "b", "a", "c", "e"];
      // b, a and c share a millisecond, so their ids order them.
      const spread = async (make: (id: string) => Promise<unknown>) => {
        for (const id of ids) {
          if (id === "b" || id === "e") tick();
          await make(id);
        }
      };
      const oldest = ["d", "a", "b", "c", "e"], newest = [...oldest].reverse();
      await spread((id) => store.createDataset({ id, agentId: AGENT }));
      await store.createDataset({ id: "z", agentId: "other" });
      expect(await paged((page) => store.listDatasets({ agentId: AGENT, ...page }))).toEqual(newest);
      expect(await paged((page) => store.listDatasets(page))).toHaveLength(6);
      await spread((id) => store.createCase({ id, datasetId: "a", input: id }));
      expect(await paged((page) => store.listCases({ datasetId: "a", ...page }))).toEqual(oldest);
      expect((await store.listCases({ datasetId: "b" })).items).toEqual([]);
      await spread((id) => store.createExperiment({ ...experiment("a"), id }));
      expect(await paged((page) => store.listExperiments({ datasetId: "a", ...page }))).toEqual(newest);
      let { version } = (await store.getExperiment("a"))!;
      await spread(async (id) => { version = (await store.saveResult("a", version, result(id, id === "a" ? "failed" : "passed"), null)).experiment.version; });
      expect(await paged((page) => store.listResults({ experimentId: "a", ...page }))).toEqual(oldest.map((id) => `a:${id}:0`));
      expect((await store.listResults({ experimentId: "a", status: "failed" })).items.map(({ caseId }) => caseId)).toEqual(["a"]);
    }));

    it("rejects a cursor of another query, a rewritten one and a limit outside 1 to 200", withStore(async (store) => {
      for (const id of ["a", "b"]) await store.createDataset({ id, agentId: AGENT });
      const { nextCursor } = await store.listDatasets({ agentId: AGENT, limit: 1 });
      await expect(store.listDatasets({ cursor: nextCursor! })).rejects.toEqual(code("InvalidCursor"));
      await expect(store.listCases({ datasetId: "a", cursor: nextCursor! })).rejects.toEqual(code("InvalidCursor"));
      const cursor = encodeCursor({ v: 1, binding: evalBinding("datasets", {}), after: [1, { $gt: "" }] });
      await expect(store.listDatasets({ cursor })).rejects.toEqual(code("InvalidCursor"));
      for (const limit of [0, 201]) await expect(store.listDatasets({ limit })).rejects.toEqual(code("InvalidConfiguration"));
    }));

    it("starts an experiment that is running, with its lease and empty counts", withFakeDate(async (store) => {
      const made = await started(store, SCOPE);
      expect(made).toMatchObject({
        ...experiment(made.datasetId, SCOPE), status: "running", leaseExpiresAt: leaseFromNow(), error: null, endedAt: null,
        summary: { total: 4, passed: 0, failed: 0, errors: 0, waiting: 0, unchecked: 0 },
      });
      expect(await store.getExperiment(made.id)).toEqual(made);
      await expect(store.createExperiment({ ...experiment(made.datasetId, SCOPE), id: made.id })).rejects.toEqual(code("EvalConflict"));
      await expect(store.createExperiment(experiment("missing"))).rejects.toEqual(code("EvalDatasetNotFound"));
      await expect(store.createExperiment(experiment(made.datasetId, OTHER.scope))).rejects.toEqual(code("EvalDatasetNotFound"));
    }));

    it("counts each result, and replaces a waiting one", withStore(async (store) => {
      const running = await started(store), { id, version } = running;
      const unchecked = await store.saveResult(id, version, result("c1", "passed"), null);
      expect(unchecked.experiment).toMatchObject({ version: version + 1, summary: { passed: 1, unchecked: 1, usage: { metrics: { inputTokens: { knownTotal: 10 } } } } });
      expect(unchecked.result).toMatchObject({ id: `${id}:c1:0`, experimentId: id, scope: {}, status: "passed" });
      const checked = await store.saveResult(id, version + 1, result("c1", "passed", { repetition: 1, checks: [{ kind: "includes", expected: "a", passed: true }] }), null);
      expect(checked.experiment.summary).toMatchObject({ passed: 2, unchecked: 1 });
      const waiting = await store.saveResult(id, version + 2, result("c2", "waiting", { waitingFor: [{ kind: "tool", tool: "refund", arguments: {} }] }), REPLAY);
      expect(waiting.experiment.summary).toMatchObject({ waiting: 1, usage: { metrics: { inputTokens: { knownTotal: 30 } } } });
      expect(await store.getReplay(waiting.result.id)).toEqual(REPLAY);
      const done = await store.saveResult(id, version + 3, result("c2", "failed", { usage: usage(15) }), REPLAY);
      expect(done.experiment.summary).toMatchObject({ passed: 2, failed: 1, waiting: 0, usage: { metrics: { inputTokens: { knownTotal: 35, knownAttempts: 3, totalAttempts: 3 } } } });
      expect(done.result.createdAt).toBe(waiting.result.createdAt);
      expect(await store.getReplay(waiting.result.id)).toBeNull();
      expect(await store.getExperiment(id)).toEqual({ ...running, ...done.experiment });
      expect(await store.getResult(done.result.id)).toEqual(done.result);
      expect((await store.listResults({ experimentId: id })).items).toHaveLength(3);
      // A result that ended stays.
      await expect(store.saveResult(id, version + 4, result("c2", "passed"), null)).rejects.toEqual(code("EvalConflict"));
      expect(await store.getExperiment(id)).toEqual({ ...running, ...done.experiment });
    }));

    it("keeps a result that is too large without its messages, tool data and replay", withStore(async (store) => {
      const { id, version } = await started(store);
      const huge = "x".repeat(MAX_RESULT_CHARS);
      const { result: saved } = await store.saveResult(id, version, result("c1", "waiting", { tools: [{ toolName: "refund", arguments: { huge }, status: "succeeded", output: huge, error: null, real: true }] }), REPLAY);
      expect(saved).toMatchObject({ text: "hello", messages: null, tools: [{ toolName: "refund", arguments: {}, output: null, real: true }] });
      // It pays for its models again, so what it already paid is kept.
      expect(await store.getReplay(saved.id)).toEqual({ models: [], tools: [], unusedUsage: saved.usage });
    }));

    it("claims a waiting, failed or abandoned experiment and nothing else", withFakeDate(async (store) => {
      const running = await started(store);
      await expect(store.claimExperiment(running.id, running.version)).rejects.toEqual(code("EvalConflict"));
      expireLease();
      await expect(store.claimExperiment(running.id, running.version + 1)).rejects.toEqual(code("EvalConflict"));
      const claimed = await store.claimExperiment(running.id, running.version);
      expect(claimed).toMatchObject({ status: "running", version: running.version + 1, leaseExpiresAt: leaseFromNow() });
      // The process that lost it cannot write any more.
      await expect(store.renewExperiment(running.id, running.version)).rejects.toEqual(code("EvalConflict"));
      await expect(store.saveResult(running.id, running.version, result("c1", "passed"), null)).rejects.toEqual(code("EvalConflict"));
      expect((await store.listResults({ experimentId: running.id })).items).toEqual([]);
      const waiting = await store.finishExperiment(running.id, claimed.version, { status: "waiting" });
      expect(waiting).toMatchObject({ status: "waiting", leaseExpiresAt: null, endedAt: null });
      const again = await store.claimExperiment(running.id, waiting.version);
      const failed = await store.finishExperiment(running.id, again.version, { status: "failed", error: ERROR });
      expect(failed).toMatchObject({ status: "failed", error: ERROR, endedAt: new Date().toISOString() });
      const retried = await store.claimExperiment(running.id, failed.version);
      expect(retried).toMatchObject({ status: "running", error: null, endedAt: null });
      const done = await store.finishExperiment(running.id, retried.version, { status: "completed" });
      const cancelled = await started(store).then(({ id, version }) => store.finishExperiment(id, version, { status: "cancelled" }));
      for (const { id, version } of [done, cancelled]) {
        for (const write of [
          () => store.claimExperiment(id, version), () => store.renewExperiment(id, version), () => store.saveResult(id, version, result("c1", "passed"), null),
          () => store.finishExperiment(id, version, { status: "completed" }),
        ])
          await expect(write()).rejects.toEqual(code("EvalConflict"));
      }
      expect(await store.getExperiment(done.id)).toEqual({ ...running, ...done });
    }));

    it("claims a completed experiment with errors, whose results may be replaced", withStore(async (store) => {
      const { id, version } = await started(store);
      const broken = await store.saveResult(id, version, result("c1", "error", { usage: usage(10), error: ERROR }), null);
      await store.saveResult(id, version + 1, result("c2", "passed", { usage: usage(10) }), null);
      const { version: ended } = await store.finishExperiment(id, version + 2, { status: "completed" });
      const claimed = await store.claimExperiment(id, ended);
      expect(claimed).toMatchObject({ status: "running", endedAt: null });
      const { experiment: retried, result: replaced } = await store.saveResult(id, claimed.version, result("c1", "passed", { usage: usage(5) }), null);
      // What the broken one cost stays in the sum.
      expect(retried.summary).toMatchObject({ passed: 2, errors: 0, usage: { metrics: { inputTokens: { knownTotal: 25, totalAttempts: 3 } } } });
      expect(replaced).toMatchObject({ id: broken.result.id, status: "passed", createdAt: broken.result.createdAt });
      expect((await store.listResults({ experimentId: id })).items).toHaveLength(2);
      const done = await store.finishExperiment(id, retried.version, { status: "completed" });
      await expect(store.claimExperiment(id, done.version)).rejects.toEqual(code("EvalConflict"));
    }));

    it("lets one of two claims, and of a claim and a renew, win", withFakeDate(async (store) => {
      for (const rival of ["claimExperiment", "renewExperiment"] as const) {
        const { id, version } = await started(store);
        expireLease();
        const settled = await Promise.allSettled([store.claimExperiment(id, version), store[rival](id, version)]);
        expect(settled.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
        expect((await store.getExperiment(id))!.version).toBe(version + 1);
      }
    }));

    it("renews the lease of a running experiment", withFakeDate(async (store) => {
      const { id, version } = await started(store);
      vi.setSystemTime(Date.now() + 1000);
      expect(await store.renewExperiment(id, version)).toMatchObject({ version: version + 1, leaseExpiresAt: leaseFromNow() });
    }));

    it("rejects an unknown experiment", withStore(async (store) => {
      expect(await store.getExperiment("missing")).toBeNull();
      expect(await store.getResult("missing")).toBeNull();
      expect(await store.getReplay("missing")).toBeNull();
      expect(await store.deleteExperiment("missing")).toBe(false);
      for (const write of [
        () => store.claimExperiment("missing", 1), () => store.renewExperiment("missing", 1), () => store.saveResult("missing", 1, result("c1", "passed"), null),
        () => store.finishExperiment("missing", 1, { status: "completed" }),
      ])
        await expect(write()).rejects.toEqual(code("EvalExperimentNotFound"));
    }));

    it("deletes a dataset with its cases only, and only without experiments; an experiment with its results", withStore(async (store) => {
      const { id, version, datasetId } = await started(store);
      const other = await started(store);
      await store.createCase({ id: "c1", datasetId, input: "x" });
      await store.createCase({ id: "c9", datasetId: other.datasetId, input: "x" });
      const { result: saved } = await store.saveResult(id, version, result("c1", "waiting"), REPLAY);
      const { result: kept } = await store.saveResult(other.id, other.version, result("c9", "waiting"), REPLAY);
      await expect(store.deleteDataset(datasetId)).rejects.toEqual(code("EvalConflict"));
      expect(await store.getCase("c1")).not.toBeNull();
      expect(await store.deleteExperiment(id)).toBe(true);
      expect([await store.getExperiment(id), await store.getResult(saved.id), await store.getReplay(saved.id)]).toEqual([null, null, null]);
      expect(await store.deleteDataset(datasetId)).toBe(true);
      expect(await store.getCase("c1")).toBeNull();
      expect(await store.getCase("c9")).not.toBeNull();
      expect(await store.getResult(kept.id)).toEqual(kept);
      expect(await store.getReplay(kept.id)).toEqual(REPLAY);
    }));

    it("never leaves a case or an experiment behind a dataset that is deleted at the same time", withStore(async (store) => {
      for (const make of [(datasetId: string) => store.createExperiment(experiment(datasetId)), (datasetId: string) => store.createCase({ datasetId, input: "x" })])
        for (let attempt = 0; attempt < 5; attempt++) {
          const { id } = await store.createDataset({ agentId: AGENT });
          const [made, deleted] = await Promise.allSettled([make(id), store.deleteDataset(id)]);
          const left = [...(await store.listExperiments({ datasetId: id })).items, ...(await store.listCases({ datasetId: id })).items];
          if (await store.getDataset(id)) {
            expect(deleted).toMatchObject({ status: "rejected", reason: { code: "EvalConflict" } });
            expect(made.status).toBe("fulfilled");
          } else {
            if (made.status === "rejected") expect(made.reason).toEqual(code("EvalDatasetNotFound"));
            expect(left).toEqual([]);
          }
        }
    }));

    it("makes many cases at the same time", withStore(async (store) => {
      const { id } = await store.createDataset({ agentId: AGENT });
      await Promise.all(Array.from({ length: 30 }, (_, index) => store.createCase({ id: `c${index}`, datasetId: id, input: "x" })));
      expect((await store.listCases({ datasetId: id, limit: 200 })).items).toHaveLength(30);
      const same = await Promise.allSettled(Array.from({ length: 4 }, () => store.createCase({ id: "same", datasetId: id, input: "x" })));
      expect(same.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      for (const one of same) if (one.status === "rejected") expect(one.reason).toEqual(code("EvalConflict"));
    }));

    it("keeps results apart when ids contain the character that joins them", withStore(async (store) => {
      const { id: datasetId } = await store.createDataset({ agentId: AGENT });
      const first = await store.createExperiment({ ...experiment(datasetId), id: "x" }), second = await store.createExperiment({ ...experiment(datasetId), id: "x:y" });
      await store.saveResult("x", first.version, result("y:c", "waiting"), null);
      await store.saveResult("x:y", second.version, result("c", "passed"), null);
      expect((await store.listResults({ experimentId: "x" })).items).toMatchObject([{ caseId: "y:c", status: "waiting" }]);
      expect((await store.listResults({ experimentId: "x:y" })).items).toMatchObject([{ caseId: "c", status: "passed" }]);
    }));

    it.each(["a\u0000b", "a\ud800b"])("finds nothing for an id or a scope with U+0000 or a lone surrogate: %j", (id) => withStore(async (store) => {
      const scope = { tenant: id };
      expect(await Promise.all([store.getDataset(id), store.getCase(id), store.getExperiment(id), store.getResult(id), store.getReplay(id), store.getDataset("a", { scope })])).toEqual([null, null, null, null, null, null]);
      expect(await Promise.all([store.deleteDataset(id), store.deleteCase(id), store.deleteExperiment(id)])).toEqual([false, false, false]);
      for (const { items } of [await store.listDatasets({ agentId: id }), await store.listDatasets({ scope }), await store.listCases({ datasetId: id }), await store.listExperiments({ datasetId: id }), await store.listResults({ experimentId: id })])
        expect(items).toEqual([]);
      await expect(store.createCase({ datasetId: id, input: "x" })).rejects.toEqual(code("EvalDatasetNotFound"));
      await expect(store.claimExperiment(id, 1)).rejects.toEqual(code("EvalExperimentNotFound"));
    })());

    it("hides every record from another scope", withStore(async (store) => {
      const { id, version, datasetId } = await started(store, { ...SCOPE, team: "x" });
      await store.createCase({ id: "c1", datasetId, input: "x" }, { scope: SCOPE });
      const { result: saved, experiment: running } = await store.saveResult(id, version, result("c1", "passed"), null);
      await store.finishExperiment(id, running.version, { status: "waiting" });
      const read = (query: { scope: Record<string, string> }) => Promise.all([
        store.getDataset(datasetId, query), store.getCase("c1", query), store.getExperiment(id, query), store.getResult(saved.id, query),
        store.listDatasets(query).then(({ items }) => items[0] ?? null), store.listCases({ datasetId, ...query }).then(({ items }) => items[0] ?? null),
        store.listExperiments({ datasetId, ...query }).then(({ items }) => items[0] ?? null), store.listResults({ experimentId: id, ...query }).then(({ items }) => items[0] ?? null),
      ]);
      expect(await read(OTHER)).toEqual(Array.from({ length: 8 }, () => null));
      expect((await read({ scope: SCOPE })).every(Boolean)).toBe(true);
      for (const [write, error] of [
        [() => store.updateDataset(datasetId, { description: "x" }, OTHER), "EvalDatasetNotFound"], [() => store.createCase({ datasetId, input: "x" }, OTHER), "EvalDatasetNotFound"],
        [() => store.updateCase("c1", { input: "y" }, OTHER), "EvalCaseNotFound"], [() => store.answerCase("c1", { toolResults: [], approvals: [] }, OTHER), "EvalCaseNotFound"],
        [() => store.claimExperiment(id, running.version + 1, OTHER), "EvalExperimentNotFound"],
      ] as const)
        await expect(write()).rejects.toEqual(code(error));
      expect([await store.deleteCase("c1", OTHER), await store.deleteExperiment(id, OTHER), await store.deleteDataset(datasetId, OTHER)]).toEqual([false, false, false]);
      expect((await read({ scope: SCOPE })).every(Boolean)).toBe(true);
    }));

    it("rejects data a store cannot keep and changes nothing", withStore(async (store) => {
      const { id, version, datasetId } = await started(store);
      const made = await store.createCase({ id: "c1", datasetId, input: "x" });
      for (const write of [
        () => store.createDataset({ id: "bad", agentId: AGENT, description: "a\u0000b" }), () => store.createCase({ id: "bad", datasetId, input: "\ud800" }),
        () => store.createCase({ id: "bad", datasetId, input: "x".repeat(1_000_001) }), () => store.answerCase("c1", { toolResults: [{ tool: "t", anyArguments: true, output: "x".repeat(1_000_001) }], approvals: [] }),
        () => store.updateCase("c1", { metadata: { n: Number.NaN } }), () => store.saveResult(id, version, result("c1", "passed", { text: "a\u0000b" }), null),
      ])
        await expect(write()).rejects.toEqual(code("InvalidData"));
      expect([await store.getDataset("bad"), await store.getCase("bad"), await store.getResult(`${id}:c1:0`)]).toEqual([null, null, null]);
      expect(await store.getCase("c1")).toEqual(made);
      expect((await store.getExperiment(id))!.version).toBe(version);
    }));

    it("lets one process at a time hold a monitor and keeps its position", withFakeDate(async (store) => {
      const since = "2026-01-01T00:00:00.000Z", first = { agentId: AGENT, scope: SCOPE, since };
      const claims = await Promise.all([store.claimMonitor(first), store.claimMonitor(first)]);
      const [claimed, ...others] = claims.filter((one) => one !== null);
      expect(others).toEqual([]);
      expect(claimed).toMatchObject({ agentId: AGENT, scope: SCOPE, scannedTo: since, recent: [], pending: [], leaseExpiresAt: leaseFromNow() });
      // Another scope is another monitor.
      expect(await store.claimMonitor({ agentId: AGENT, scope: {}, since })).not.toBeNull();
      const { id, version } = claimed!, renewed = await store.renewMonitor(id, version);
      await expect(store.renewMonitor(id, version)).rejects.toEqual(code("EvalConflict"));
      const position = { scannedTo: "2026-01-02T00:00:00.000Z", recent: [{ id: "s1", at: "2026-01-02T00:00:00.000Z" }], pending: [{ id: "s2", at: since, tries: 1, scorers: ["polite"], waitsFor: null }] };
      await store.finishMonitor(id, renewed.version, position);
      await expect(store.finishMonitor(id, renewed.version, position)).rejects.toEqual(code("EvalConflict"));
      const again = await store.claimMonitor({ ...first, since: "2020-01-01T00:00:00.000Z" });
      expect(again).toMatchObject(position);
      expireLease();
      const taken = await store.claimMonitor(first);
      expect(taken).toMatchObject(position);
      await expect(store.renewMonitor(id, again!.version)).rejects.toEqual(code("EvalConflict"));
    }));

    it("keeps one score per run and scorer, lists the newest runs first and counts them per day", withStore(async (store) => {
      const day = (n: number) => `2026-01-0${n}T10:00:00.000Z`;
      await Promise.all([0, 1, 0, 1].map((score) => store.saveRunScores([runScore("s0", null, score, day(1), { agentId: "clicks" })])));
      expect((await store.listRunScores({ agentId: "clicks" })).items).toHaveLength(1);
      await store.saveRunScores([runScore("s1", "polite", 0.5, day(1)), runScore("s1", "kind", 1, day(1), { passed: true })]);
      await store.saveRunScores([runScore("s2", "polite", 0, day(2), { passed: false }), runScore("s2", null, 0, day(2), { passed: false, reason: "Bad" })]);
      await store.saveRunScores([runScore("s3", "polite", 1, day(2)), runScore("s3", "kind", null, day(2), { error: ERROR })]);
      await store.saveRunScores([runScore("s4", "polite", 1, day(3), { scope: OTHER.scope }), runScore("s5", "polite", 1, day(3), { agentId: "other" })]);
      const replaced = runScore("s2", null, 1, day(2), { passed: true });
      await store.saveRunScores([replaced]);
      const query = { agentId: AGENT, scope: SCOPE };
      expect((await store.listRunScores({ ...query, scorer: null })).items).toEqual([replaced]);
      const all = await paged((page) => store.listRunScores({ ...query, ...page }));
      expect(all).toHaveLength(6);
      expect((await store.listRunScores(query)).items.map(({ ranAt }) => ranAt)).toEqual([day(2), day(2), day(2), day(2), day(1), day(1)]);
      expect((await store.listRunScores({ ...query, passed: false })).items.map(({ id }) => id)).toEqual([runScore("s2", "polite", 0, day(2)).id]);
      expect((await store.listRunScores({ ...query, passed: true })).items).toHaveLength(2);
      expect((await store.listRunScores({ ...query, streamId: "s1", scorer: "kind" })).items).toHaveLength(1);
      expect((await store.listRunScores({ agentId: AGENT })).items).toHaveLength(7);
      expect(await store.summarizeRunScores({ ...query, since: day(1) })).toEqual([
        { day: "2026-01-01", scorer: "kind", count: 1, average: 1, failed: 0, errors: 0 }, { day: "2026-01-01", scorer: "polite", count: 1, average: 0.5, failed: 0, errors: 0 },
        { day: "2026-01-02", scorer: null, count: 1, average: 1, failed: 0, errors: 0 }, { day: "2026-01-02", scorer: "kind", count: 0, average: null, failed: 0, errors: 1 },
        { day: "2026-01-02", scorer: "polite", count: 2, average: 0.5, failed: 1, errors: 0 },
      ]);
      expect(await store.summarizeRunScores({ ...query, since: day(3) })).toEqual([]);
      expect(await store.deleteRunScores("s1", OTHER)).toBe(false);
      expect(await store.deleteRunScores("s1", { scope: SCOPE })).toBe(true);
      expect(await store.deleteRunScores("s1")).toBe(false);
      expect((await store.listRunScores(query)).items).toHaveLength(4);
      await expect(store.saveRunScores([runScore("s6", "polite", 1, day(3)), runScore("s6", "kind", 1, day(3), { reason: "a\u0000" })])).rejects.toEqual(code("InvalidData"));
      expect((await store.listRunScores({ ...query, streamId: "s6" })).items).toEqual([]);
    }));

    it("rejects Disposed after close, which may be called again", async () => {
      const store = await factory();
      await Promise.all([store.close(), store.close()]);
      for (const call of [
        () => store.createDataset({ agentId: AGENT }), () => store.getDataset("a"), () => store.listDatasets(), () => store.updateDataset("a", {}), () => store.deleteDataset("a"),
        () => store.createCase({ datasetId: "a", input: "x" }), () => store.getCase("a"), () => store.listCases({ datasetId: "a" }), () => store.updateCase("a", {}),
        () => store.answerCase("a", { toolResults: [], approvals: [] }), () => store.deleteCase("a"), () => store.createExperiment(experiment("a")),
        () => store.getExperiment("a"), () => store.listExperiments({ datasetId: "a" }), () => store.claimExperiment("a", 1), () => store.renewExperiment("a", 1),
        () => store.saveResult("a", 1, result("c1", "passed"), null), () => store.finishExperiment("a", 1, { status: "completed" }), () => store.deleteExperiment("a"),
        () => store.getResult("a"), () => store.listResults({ experimentId: "a" }), () => store.getReplay("a"),
        () => store.claimMonitor({ agentId: "a", scope: {}, since: "" }), () => store.renewMonitor("a", 1), () => store.finishMonitor("a", 1, { scannedTo: "", recent: [], pending: [] }),
        () => store.saveRunScores([]), () => store.listRunScores({ agentId: "a" }), () => store.summarizeRunScores({ agentId: "a", since: "" }), () => store.deleteRunScores("a"),
      ])
        await expect(call()).rejects.toEqual(code("Disposed"));
    });
  });
}
