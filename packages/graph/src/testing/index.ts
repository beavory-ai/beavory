import { describe, expect, it, vi } from "vitest";
import { aggregateUsage, encodeCursor, type ErrorInfo, type JsonObject } from "@beavory/core";
import { graphAgentsBinding, graphRunsBinding, graphStepsBinding } from "../cursor.js";
import { CHECKPOINT_VERSION } from "../engine.js";
import { GRAPH_RUN_LEASE_MS } from "../run-state.js";
import { GRAPH_STOP_REASON, type GraphCheckpoint, type AgentRunEntry, type GraphInterrupt, type StepEntry } from "../events.js";
import type { CreateGraphRun, GraphRunOutcome, GraphStore } from "../store.js";

const GRAPH = "conformance";
const ERROR: ErrorInfo = { source: "application", name: "Error", code: "Boom", message: "boom", retryable: false };
const INTERRUPT: GraphInterrupt = { id: "0:a", node: "a", definitionId: "approve", definitionVersion: 1, payload: { amount: 5 }, responseJsonSchema: { type: "boolean" } };
const CHECKPOINT: GraphCheckpoint = {
  version: CHECKPOINT_VERSION, graphId: GRAPH, step: 0, state: { v: 1 }, context: { tenantId: "t1" }, joins: [[]],
  pending: { nodes: ["a", "b"], updates: { b: { v: 2 } }, suspended: [INTERRUPT] },
};
const step = (index: number): StepEntry<JsonObject> => ({ index, nodes: ["a"], updates: { a: { v: index } }, state: { v: index } });
const agentRun = (step: number, id: string, startedAt = "2026-01-01T00:00:00.000Z"): AgentRunEntry => ({
  step, node: "a", id, agentId: "writer", stored: false, turns: [], modelAttempts: [], toolExecutions: [],
  request: { instructions: { sections: [] }, tools: ["search"], modelOptions: null, output: null },
  stream: {
    id, agentId: "writer", threadId: "t", scope: {}, triggerMessageId: null, outputMessageIds: [], status: "completed", reason: null, startedAt, endedAt: startedAt, durationMs: 1, error: null, output: null,
    directUsage: aggregateUsage([]),
  },
  messages: [{ schemaVersion: 1, id: "m", role: "user", content: [{ type: "text", text: "hi" }] }],
});
const pause = () => new Promise((done) => setTimeout(done, 5));
const code = (value: string) => expect.objectContaining({ code: value });
/** The lease a write made now grants; Date is faked, so it does not move on its own. */
const leaseFromNow = () => new Date(Date.now() + GRAPH_RUN_LEASE_MS).toISOString();
const expireLease = () => vi.setSystemTime(Date.now() + GRAPH_RUN_LEASE_MS + 1);

/** Shared behavior every GraphStore implementation must pass. */
export function graphStoreConformance(name: string, factory: () => Promise<GraphStore>): void {
  const withStore = (test: (store: GraphStore) => Promise<void>) => async () => {
    const store = await factory();
    try { await test(store); } finally { await store.close(); }
  };
  const withFakeDate = (test: (store: GraphStore) => Promise<void>) => withStore(async (store) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try { await test(store); } finally { vi.useRealTimers(); }
  });
  const suspendedRun = async (store: GraphStore, scope = { userId: "u1" }) => {
    const run = await store.create({ graphId: GRAPH, scope, input: { v: 0 } });
    return store.finish(GRAPH, run.runId, run.version, { status: "suspended", state: { v: 1 }, interrupts: [INTERRUPT], checkpoint: CHECKPOINT });
  };

  describe(name, () => {
    it("create starts a running run", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, scope: { userId: "u1" }, input: { text: "hi" } });
      expect(run).toMatchObject({
        graphId: GRAPH, scope: { userId: "u1" }, status: "running", input: { text: "hi" },
        state: null, interrupts: [], checkpoint: null, reason: null, error: null
      });
      expect(run.runId).toEqual(expect.any(String));
      expect(run.createdAt).toEqual(run.updatedAt);
      expect((await store.create({ graphId: GRAPH, runId: "fixed", input: null })).runId).toBe("fixed");
    }));

    it("finds nothing for an id or a scope with U+0000", withStore(async (store) => {
      const id = "a\u0000b", scope = { tenant: id };
      expect(await Promise.all([store.get(id, "r"), store.get("g", id), store.get("g", "r", { scope })])).toEqual([null, null, null]);
      expect([await store.list({ graphId: id }), await store.list({ graphId: "g", scope })].flatMap(({ items }) => items)).toEqual([]);
      expect(await store.delete("g", id)).toBe(false);
    }));

    it("create keeps context", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null, context: { tenantId: "t1" } });
      expect(run.context).toEqual({ tenantId: "t1" });
      expect((await store.get(GRAPH, run.runId))!.context).toEqual({ tenantId: "t1" });
      const without = await store.create({ graphId: GRAPH, input: null, context: null });
      expect((await store.get(GRAPH, without.runId))!.context).toBeNull();
      expect((await store.get(GRAPH, (await store.create({ graphId: GRAPH, input: null })).runId))!.context).toBeNull();
    }));

    it("finish with a context replaces the stored context; without one keeps it", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null, context: { tenantId: "t1" } });
      const suspended = await store.finish(GRAPH, run.runId, run.version, { status: "suspended", state: {}, interrupts: [INTERRUPT], checkpoint: CHECKPOINT });
      expect((await store.get(GRAPH, run.runId))!.context).toEqual({ tenantId: "t1" });
      const claimed = await store.claim(GRAPH, run.runId, suspended.version);
      await store.finish(GRAPH, run.runId, claimed.version, { status: "completed", state: {}, context: { tenantId: "t2" } });
      expect((await store.get(GRAPH, run.runId))!.context).toEqual({ tenantId: "t2" });
    }));

    it("duplicate runId conflicts", withStore(async (store) => {
      await store.create({ graphId: GRAPH, runId: "same", input: null });
      await expect(store.create({ graphId: GRAPH, runId: "same", input: null })).rejects.toEqual(code("GraphRunConflict"));
      await expect(store.create({ graphId: "other", runId: "same", input: null })).resolves.toMatchObject({ runId: "same" });
    }));

    it("step appends a step, sets state and bumps version", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null });
      const next = await store.step(GRAPH, run.runId, run.version, step(0));
      expect(next).toMatchObject({ status: "running", version: run.version + 1, state: { v: 0 } });
      const page = await store.steps(GRAPH, run.runId);
      expect(page.items).toEqual([expect.objectContaining({ graphId: GRAPH, runId: run.runId, index: 0, nodes: ["a"], updates: { a: { v: 0 } }, state: { v: 0 } })]);
    }));

    it("stale version conflicts on step, claim and finish", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null });
      await store.step(GRAPH, run.runId, run.version, step(0));
      await expect(store.step(GRAPH, run.runId, run.version, step(1))).rejects.toEqual(code("GraphRunConflict"));
      await expect(store.finish(GRAPH, run.runId, run.version, { status: "completed", state: {} })).rejects.toEqual(code("GraphRunConflict"));
      const suspended = await suspendedRun(store);
      await expect(store.claim(GRAPH, suspended.runId, suspended.version - 1)).rejects.toEqual(code("GraphRunConflict"));
    }));

    it("a step index that is already stored conflicts and changes nothing", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null });
      const { version } = await store.step(GRAPH, run.runId, run.version, step(0));
      await expect(store.step(GRAPH, run.runId, version, step(0))).rejects.toEqual(code("GraphRunConflict"));
      expect((await store.get(GRAPH, run.runId))!.version).toBe(version);
      expect((await store.steps(GRAPH, run.runId)).items).toHaveLength(1);
    }));

    it("claim takes a suspended run, a failed run or a running run whose lease expired", withFakeDate(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null });
      await expect(store.claim(GRAPH, run.runId, run.version)).rejects.toEqual(code("GraphRunConflict"));
      expect(await store.get(GRAPH, run.runId)).toEqual(run);
      const suspended = await suspendedRun(store);
      await expect(store.claim(GRAPH, suspended.runId, suspended.version, { scope: { userId: "u1" } }))
        .resolves.toMatchObject({ status: "running", version: suspended.version + 1 });
      expireLease();
      await expect(store.claim(GRAPH, run.runId, run.version - 1)).rejects.toEqual(code("GraphRunConflict"));
      await expect(store.claim(GRAPH, run.runId, run.version))
        .resolves.toMatchObject({ status: "running", version: run.version + 1, leaseExpiresAt: leaseFromNow() });
      // A retry of a failed run starts again without the failure's reason and error.
      const doomed = await store.create({ graphId: GRAPH, input: null });
      const stepped = await store.step(GRAPH, doomed.runId, doomed.version, step(0));
      const failed = await store.finish(GRAPH, doomed.runId, stepped.version, { status: "failed", error: ERROR });
      const retried = await store.claim(GRAPH, doomed.runId, failed.version);
      expect(retried).toMatchObject({ status: "running", version: failed.version + 1, state: { v: 0 }, reason: null, error: null, leaseExpiresAt: leaseFromNow() });
      expect(await store.get(GRAPH, doomed.runId)).toEqual(retried);
      for (const ended of [
        { status: "completed", state: {} }, { status: "cancelled", reason: "stop" }, { status: "stopped", reason: GRAPH_STOP_REASON.STEP_LIMIT },
      ] as const) {
        const other = await store.create({ graphId: GRAPH, input: null });
        const finished = await store.finish(GRAPH, other.runId, other.version, ended);
        await expect(store.claim(GRAPH, other.runId, finished.version)).rejects.toEqual(code("GraphRunConflict"));
        expect(await store.get(GRAPH, other.runId)).toEqual(finished);
      }
    }));

    it("create, claim, step and renew grant a lease; finish clears it", withFakeDate(async (store) => {
      const later = () => vi.setSystemTime(Date.now() + 1000);
      const run = await store.create({ graphId: GRAPH, input: null });
      expect(run.leaseExpiresAt).toBe(leaseFromNow());
      later();
      const stepped = await store.step(GRAPH, run.runId, run.version, step(0));
      expect(stepped.leaseExpiresAt).toBe(leaseFromNow());
      later();
      const renewed = await store.renew(GRAPH, run.runId, stepped.version);
      expect(renewed).toMatchObject({ status: "running", version: stepped.version + 1, state: { v: 0 }, leaseExpiresAt: leaseFromNow() });
      expect(await store.get(GRAPH, run.runId)).toEqual(renewed);
      const suspended = await store.finish(GRAPH, run.runId, renewed.version, { status: "suspended", state: {}, interrupts: [INTERRUPT], checkpoint: CHECKPOINT });
      expect(suspended.leaseExpiresAt).toBeNull();
      later();
      const claimed = await store.claim(GRAPH, run.runId, suspended.version);
      expect(claimed.leaseExpiresAt).toBe(leaseFromNow());
      expect((await store.finish(GRAPH, run.runId, claimed.version, { status: "completed", state: {} })).leaseExpiresAt).toBeNull();
    }));

    it("renew needs a running run at its version and changes nothing otherwise", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null });
      await expect(store.renew(GRAPH, run.runId, run.version - 1)).rejects.toEqual(code("GraphRunConflict"));
      expect(await store.get(GRAPH, run.runId)).toEqual(run);
      const suspended = await suspendedRun(store);
      await expect(store.renew(GRAPH, suspended.runId, suspended.version)).rejects.toEqual(code("GraphRunConflict"));
      expect(await store.get(GRAPH, suspended.runId)).toEqual(suspended);
    }));

    it("a claim and a renew of an expired run at one version: only one wins", withFakeDate(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null });
      expireLease();
      const results = await Promise.allSettled([store.claim(GRAPH, run.runId, run.version), store.renew(GRAPH, run.runId, run.version)]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: code("GraphRunConflict") });
    }));

    it("after a claim of an expired run, the old writer's renew and step conflict", withFakeDate(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null });
      expireLease();
      const claimed = await store.claim(GRAPH, run.runId, run.version);
      await expect(store.renew(GRAPH, run.runId, run.version)).rejects.toEqual(code("GraphRunConflict"));
      await expect(store.step(GRAPH, run.runId, run.version, step(0))).rejects.toEqual(code("GraphRunConflict"));
      expect(await store.get(GRAPH, run.runId)).toEqual(claimed);
      expect((await store.steps(GRAPH, run.runId)).items).toEqual([]);
    }));

    it("only one concurrent claim wins", withStore(async (store) => {
      const suspended = await suspendedRun(store);
      const results = await Promise.allSettled([
        store.claim(GRAPH, suspended.runId, suspended.version),
        store.claim(GRAPH, suspended.runId, suspended.version),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: code("GraphRunConflict") });
    }));

    it("finish stores outcomes", withStore(async (store) => {
      const suspended = await suspendedRun(store);
      expect(suspended).toMatchObject({ status: "suspended", state: { v: 1 }, interrupts: [INTERRUPT], checkpoint: CHECKPOINT });
      const claimed = await store.claim(GRAPH, suspended.runId, suspended.version);
      await expect(store.finish(GRAPH, claimed.runId, claimed.version, { status: "completed", state: { v: 9 } }))
        .resolves.toMatchObject({ status: "completed", state: { v: 9 }, interrupts: [], checkpoint: null, reason: null, error: null });
      // A failed run's reason is its error's code; a cancelled or stopped run has a reason and no error, as an Agent's.
      for (const [outcome, stored] of [
        [{ status: "failed", error: ERROR }, { status: "failed", reason: ERROR.code, error: ERROR }],
        [{ status: "cancelled", reason: "user left" }, { status: "cancelled", reason: "user left", error: null }],
        [{ status: "stopped", reason: GRAPH_STOP_REASON.STEP_LIMIT }, { status: "stopped", reason: GRAPH_STOP_REASON.STEP_LIMIT, error: null }],
      ] as const) {
        const run = await store.create({ graphId: GRAPH, input: null });
        const stepped = await store.step(GRAPH, run.runId, run.version, step(0));
        await expect(store.finish(GRAPH, run.runId, stepped.version, outcome))
          .resolves.toMatchObject({ ...stored, state: { v: 0 }, interrupts: [], checkpoint: null, leaseExpiresAt: null });
        expect(await store.get(GRAPH, run.runId)).toMatchObject(stored);
        expect((await store.list({ graphId: GRAPH, status: outcome.status })).items.map((item) => item.runId)).toContain(run.runId);
      }
    }));

    it("unknown run is GraphRunNotFound for claim, renew, step and finish; get returns null", withStore(async (store) => {
      await expect(store.claim(GRAPH, "missing", 1)).rejects.toEqual(code("GraphRunNotFound"));
      await expect(store.renew(GRAPH, "missing", 1)).rejects.toEqual(code("GraphRunNotFound"));
      await expect(store.step(GRAPH, "missing", 1, step(0))).rejects.toEqual(code("GraphRunNotFound"));
      await expect(store.finish(GRAPH, "missing", 1, { status: "completed", state: {} })).rejects.toEqual(code("GraphRunNotFound"));
      expect(await store.get(GRAPH, "missing")).toBeNull();
    }));

    it("scope filters get, list, claim and delete", withStore(async (store) => {
      const run = await suspendedRun(store, { userId: "u1" });
      const other = { scope: { userId: "u2" } };
      expect(await store.get(GRAPH, run.runId, other)).toBeNull();
      expect((await store.list({ graphId: GRAPH, ...other })).items).toEqual([]);
      await expect(store.claim(GRAPH, run.runId, run.version, other)).rejects.toEqual(code("GraphRunNotFound"));
      expect(await store.delete(GRAPH, run.runId, other)).toBe(false);
      expect((await store.steps(GRAPH, run.runId, other)).items).toEqual([]);
      expect(await store.get(GRAPH, run.runId, { scope: { userId: "u1" } })).not.toBeNull();
    }));

    it("list is newest first, filters by status and pages with a cursor", withStore(async (store) => {
      const older = await store.create({ graphId: GRAPH, input: null });
      await pause();
      const newer = await suspendedRun(store);
      await store.create({ graphId: "other", input: null });
      const first = await store.list({ graphId: GRAPH, limit: 1 });
      expect(first.items.map((run) => run.runId)).toEqual([newer.runId]);
      expect(first.nextCursor).toEqual(expect.any(String));
      const second = await store.list({ graphId: GRAPH, limit: 1, cursor: first.nextCursor! });
      expect(second.items.map((run) => run.runId)).toEqual([older.runId]);
      expect(second.nextCursor).toBeNull();
      expect((await store.list({ graphId: GRAPH, status: "suspended" })).items.map((run) => run.runId)).toEqual([newer.runId]);
      await expect(store.list({ graphId: "other", cursor: first.nextCursor! })).rejects.toThrow();
    }));

    it("list pages without gaps when runs share a millisecond", withStore(async (store) => {
      const created = await Promise.all([0, 1, 2, 3, 4].map(() => store.create({ graphId: GRAPH, input: null })));
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await store.list({ graphId: GRAPH, limit: 2, cursor });
        seen.push(...page.items.map((run) => run.runId));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      const newestFirst = [...created].sort((a, b) => a.createdAt === b.createdAt ? (a.runId < b.runId ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1);
      expect(seen).toEqual(newestFirst.map((run) => run.runId));
    }));

    it("compare-and-set checks status as well as version", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null });
      const done = await store.finish(GRAPH, run.runId, run.version, { status: "completed", state: {} });
      await expect(store.step(GRAPH, run.runId, done.version, step(0))).rejects.toEqual(code("GraphRunConflict"));
      await expect(store.finish(GRAPH, run.runId, done.version, { status: "completed", state: {} })).rejects.toEqual(code("GraphRunConflict"));
      await expect(store.claim(GRAPH, run.runId, done.version)).rejects.toEqual(code("GraphRunConflict"));
      await expect(store.renew(GRAPH, run.runId, done.version)).rejects.toEqual(code("GraphRunConflict"));
    }));

    it("a cursor whose position was rewritten is rejected with InvalidCursor", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null });
      const runs = (after: unknown) => encodeCursor({ v: 1, binding: graphRunsBinding({ graphId: GRAPH }), after });
      const steps = (after: unknown) => encodeCursor({ v: 1, binding: graphStepsBinding(GRAPH, run.runId), after });
      for (const after of [{ $ne: null }, ["a"], [1, 2], "x"])
        await expect(store.list({ graphId: GRAPH, cursor: runs(after) })).rejects.toEqual(code("InvalidCursor"));
      for (const after of [{ $gt: 0 }, -1, 1.5, "0"])
        await expect(store.steps(GRAPH, run.runId, { cursor: steps(after) })).rejects.toEqual(code("InvalidCursor"));
    }));

    it("list rejects limit 0 and 201", withStore(async (store) => {
      await expect(store.list({ graphId: GRAPH, limit: 0 })).rejects.toThrow();
      await expect(store.list({ graphId: GRAPH, limit: 201 })).rejects.toThrow();
    }));

    it("steps page in index order", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null });
      let version = run.version;
      for (const index of [2, 0, 1]) version = (await store.step(GRAPH, run.runId, version, step(index))).version;
      const first = await store.steps(GRAPH, run.runId, { limit: 2 });
      expect(first.items.map((entry) => entry.index)).toEqual([0, 1]);
      const second = await store.steps(GRAPH, run.runId, { limit: 2, cursor: first.nextCursor! });
      expect(second.items.map((entry) => entry.index)).toEqual([2]);
      expect(second.nextCursor).toBeNull();
    }));

    it("keeps the Agents of a step, and of the step a run ends or pauses in, in order", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, scope: { userId: "u1" }, input: null });
      const later = "2026-01-01T00:00:01.000Z";
      const stepped = await store.step(GRAPH, run.runId, run.version, { ...step(0), agents: [agentRun(0, "c", later), agentRun(0, "b"), agentRun(0, "a")] });
      const suspended = await store.finish(GRAPH, run.runId, stepped.version, { status: "suspended", state: {}, interrupts: [INTERRUPT], checkpoint: CHECKPOINT, agents: [agentRun(1, "d")] });
      const claimed = await store.claim(GRAPH, run.runId, suspended.version);
      // The same step and id again: the later one replaces it.
      await store.finish(GRAPH, run.runId, claimed.version, { status: "failed", error: ERROR, agents: [{ ...agentRun(1, "d"), node: "b" }] });
      const all = await store.agents(GRAPH, run.runId);
      expect(all.items.map(({ step, id, node }) => [step, id, node])).toEqual([[0, "a", "a"], [0, "b", "a"], [0, "c", "a"], [1, "d", "b"]]);
      expect(all.items[0]).toEqual({ graphId: GRAPH, runId: run.runId, ...agentRun(0, "a") });
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await store.agents(GRAPH, run.runId, { limit: 1, cursor });
        seen.push(...page.items.map(({ id }) => id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(seen).toEqual(["a", "b", "c", "d"]);
      // Neither the steps nor the run repeat them.
      expect((await store.steps(GRAPH, run.runId)).items[0]).not.toHaveProperty("agents");
      expect(await store.get(GRAPH, run.runId)).not.toHaveProperty("agents");
      expect((await store.agents(GRAPH, run.runId, { scope: { userId: "u2" } })).items).toEqual([]);
      for (const after of [{ $gt: 0 }, 1, [0, "a"], ["0", "a", "a"], [0, 1, 2]])
        await expect(store.agents(GRAPH, run.runId, { cursor: encodeCursor({ v: 1, binding: graphAgentsBinding(GRAPH, run.runId), after }) })).rejects.toEqual(code("InvalidCursor"));
      await store.delete(GRAPH, run.runId);
      await store.create({ graphId: GRAPH, runId: run.runId, input: null });
      expect((await store.agents(GRAPH, run.runId)).items).toEqual([]);
    }));

    it("a write that conflicts stores no Agents", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null });
      await expect(store.step(GRAPH, run.runId, run.version - 1, { ...step(0), agents: [agentRun(0, "a")] })).rejects.toEqual(code("GraphRunConflict"));
      expect((await store.agents(GRAPH, run.runId)).items).toEqual([]);
    }));

    it("delete removes the run and its steps", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: null });
      await store.step(GRAPH, run.runId, run.version, step(0));
      expect(await store.delete(GRAPH, run.runId)).toBe(true);
      expect(await store.delete(GRAPH, run.runId)).toBe(false);
      expect(await store.get(GRAPH, run.runId)).toBeNull();
      expect((await store.steps(GRAPH, run.runId)).items).toEqual([]);
    }));

    it("a writer of a deleted run cannot change a replacement with the same runId", withStore(async (store) => {
      const stale = await store.step(GRAPH, "reused", (await store.create({ graphId: GRAPH, runId: "reused", input: null })).version, step(0));
      expect(await store.delete(GRAPH, "reused")).toBe(true);
      const replacement = await store.create({ graphId: GRAPH, runId: "reused", input: null });
      await store.step(GRAPH, "reused", replacement.version, step(0));
      await expect(store.step(GRAPH, "reused", stale.version, step(5))).rejects.toEqual(code("GraphRunConflict"));
      await expect(store.finish(GRAPH, "reused", stale.version, { status: "completed", state: {} })).rejects.toEqual(code("GraphRunConflict"));
    }));

    it("returned runs are immutable snapshots", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, input: { list: [1] } });
      try { (run.input as { list: number[] }).list.push(2); } catch { /* frozen snapshots may throw */ }
      expect((await store.get(GRAPH, run.runId))!.input).toEqual({ list: [1] });
    }));

    it("rejects unstorable and non-JSON data and changes nothing", withStore(async (store) => {
      const invalid = (target: string) => expect.objectContaining({ code: "InvalidData", details: expect.objectContaining({ target }) });
      for (const [input, target] of [
        [{ graphId: GRAPH, runId: "bad", input: { text: "a\u0000b" } }, "input"],
        [{ graphId: GRAPH, runId: "bad", input: null, context: { t: "\ud800" } }, "context"],
        [{ graphId: GRAPH, runId: "bad", input: { n: Number.NaN } }, "input"],
      ] as const)
        await expect(store.create(input as CreateGraphRun)).rejects.toEqual(invalid(target));
      expect(await store.get(GRAPH, "bad")).toBeNull();
      const run = await store.create({ graphId: GRAPH, input: null });
      for (const [entry, target] of [
        [{ ...step(0), state: { v: "a\u0000b" } }, "state"],
        [{ ...step(0), updates: { a: { v: "a\u0000b" } } }, "update"],
        [{ ...step(0), state: { at: new Date() } }, "state"],
        [{ ...step(0), updates: { a: { at: new Date() } } }, "update"],
      ] as const)
        await expect(store.step(GRAPH, run.runId, run.version, entry as StepEntry<JsonObject>)).rejects.toEqual(invalid(target));
      expect(await store.get(GRAPH, run.runId)).toEqual(run);
      expect((await store.steps(GRAPH, run.runId)).items).toEqual([]);
      // The rejected writes left the version as it was: a valid step at it succeeds.
      const stepped = await store.step(GRAPH, run.runId, run.version, step(0));
      for (const [outcome, target] of [
        [{ status: "suspended", state: {}, interrupts: [{ ...INTERRUPT, payload: { text: "\ud800" } }], checkpoint: CHECKPOINT }, "payload"],
        [{ status: "completed", state: { v: "a\u0000b" } }, "state"],
        [{ status: "completed", state: {}, context: { t: "a\u0000b" } }, "context"],
      ] as const)
        await expect(store.finish(GRAPH, run.runId, stepped.version, outcome as GraphRunOutcome)).rejects.toEqual(invalid(target));
      expect(await store.get(GRAPH, run.runId)).toEqual(stepped);
    }));

    it("isolates runs of different graphs with the same runId", withStore(async (store) => {
      const g1 = await store.create({ graphId: "g1", runId: "same", input: { graph: 1 } });
      const g2 = await store.create({ graphId: "g2", runId: "same", input: { graph: 2 } });
      expect(await store.get("g1", "same")).toMatchObject({ graphId: "g1", input: { graph: 1 } });
      expect((await store.list({ graphId: "g1" })).items.map((run) => run.graphId)).toEqual(["g1"]);
      const stepped = await store.step("g1", "same", g1.version, step(0));
      const suspended = await store.finish("g1", "same", stepped.version, { status: "suspended", state: {}, interrupts: [INTERRUPT], checkpoint: CHECKPOINT });
      await store.claim("g1", "same", suspended.version);
      expect((await store.steps("g1", "same")).items).toHaveLength(1);
      expect((await store.steps("g2", "same")).items).toEqual([]);
      expect(await store.get("g2", "same")).toEqual(g2);
      expect(await store.delete("g1", "same")).toBe(true);
      expect(await store.get("g1", "same")).toBeNull();
      expect(await store.get("g2", "same")).toEqual(g2);
    }));

    it("steps checks scope, limit and cursor", withStore(async (store) => {
      const run = await store.create({ graphId: GRAPH, scope: { userId: "u1" }, input: null });
      let version = run.version;
      for (const index of [0, 1]) version = (await store.step(GRAPH, run.runId, version, step(index))).version;
      expect(await store.steps(GRAPH, run.runId, { scope: { userId: "other" } })).toEqual({ items: [], nextCursor: null });
      for (const limit of [0, 201])
        await expect(store.steps(GRAPH, run.runId, { limit })).rejects.toEqual(code("InvalidConfiguration"));
      const first = await store.steps(GRAPH, run.runId, { limit: 1 });
      const other = await store.create({ graphId: GRAPH, scope: { userId: "u1" }, input: null });
      await expect(store.steps(GRAPH, other.runId, { cursor: first.nextCursor! })).rejects.toEqual(code("InvalidCursor"));
    }));

    it("close is idempotent and every later call rejects Disposed", async () => {
      const store = await factory();
      await Promise.all([store.close(), store.close()]);
      await store.close();
      for (const call of [
        () => store.create({ graphId: GRAPH, input: null }),
        () => store.get(GRAPH, "r1"),
        () => store.list({ graphId: GRAPH }),
        () => store.claim(GRAPH, "r1", 1),
        () => store.renew(GRAPH, "r1", 1),
        () => store.step(GRAPH, "r1", 1, step(0)),
        () => store.finish(GRAPH, "r1", 1, { status: "completed", state: {} }),
        () => store.steps(GRAPH, "r1"),
        () => store.delete(GRAPH, "r1"),
      ])
        await expect(call()).rejects.toEqual(code("Disposed"));
    });
  });
}
