import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import type { CommitBatch, MessageData } from "@beavory/core";
import { initialBatch } from "@beavory/core/testing/storage-conformance";
import { createPostgresqlBackend } from "../src/backend.js";
import { connectionString, interceptPool, testDatabase } from "./database-fixture.js";

const { newPool, newSchema } = testDatabase();
const LOCK = "pg_advisory_xact_lock";
const message = (id: string): MessageData => ({ schemaVersion: 1, id, role: "user", content: [{ type: "text", text: id }] });
const withMessage = (batch: CommitBatch): CommitBatch => ({ ...batch, messages: { keep: 0, append: [message("m")], openToolCalls: false } });

/** Pools whose commits all pass their checks before the first one writes. Without `locks` they do not wait for each other's. */
function racing(count: number, { locks }: { locks: boolean }): { pools: Pool[]; start: () => void; violations: () => number } {
  let started = false, violations = 0, arrived = 0, release = () => { };
  const all = new Promise<void>((resolve) => { release = resolve; });
  const pools = Array.from({ length: count }, () => {
    let writing = false;
    return interceptPool(newPool(), async (send, sql) => {
      if (started && !locks && sql.includes(LOCK)) return { rows: [], rowCount: 0 };
      if (started && !writing && /^\s*INSERT/.test(sql)) {
        writing = true;
        if (++arrived === count) release();
        await all;
      }
      return send().catch((error) => {
        if (error.code === "23505") violations++;
        throw error;
      });
    });
  });
  return { pools, start: () => { started = true; }, violations: () => violations };
}

describe.skipIf(!connectionString)("PostgreSQL commits (requires BEAVORY_TEST_POSTGRES_URL)", () => {
  async function race(batches: CommitBatch[], locks: boolean) {
    const schema = newSchema(), { pools, start, violations } = racing(batches.length, { locks });
    const backends = await Promise.all(pools.map((pool) => createPostgresqlBackend({ pool, schema })));
    const leases = new Map<string, Awaited<ReturnType<(typeof backends)[0]["ownership"]["acquire"]>>>();
    for (const { threadId } of batches)
      if (!leases.has(threadId)) leases.set(threadId, await backends[0]!.ownership.acquire({ threadId, ownerToken: "owner", ttlMs: 60000 }));
    start();
    const results = await Promise.allSettled(batches.map((batch, index) => backends[index]!.commits.commit(batch, leases.get(batch.threadId)!)));
    return { results, violations: violations(), backend: backends[0]! };
  }

  it.each([["a message", withMessage(initialBatch())], ["no message", initialBatch()]])(
    "returns the stored receipt when the same commit with %s was stored by a writer it did not wait for", async (_name, batch) => {
      const { results, violations, backend } = await race([batch, batch], false);
      expect(violations).toBe(1);
      const receipt = { commitId: batch.commitId, threadId: batch.threadId, revision: 1, checkpointId: batch.checkpoint.id };
      expect(results).toEqual([{ status: "fulfilled", value: receipt }, { status: "fulfilled", value: receipt }]);
      expect(await backend.checkpoints.list(batch.threadId)).toHaveLength(1);
    });

  it("rejects the loser when another payload took the commitId, though nothing but the receipt collides", async () => {
    const { results, violations, backend } = await race([initialBatch("one"), { ...initialBatch("two"), commitId: initialBatch("one").commitId }], false);
    expect(violations).toBe(1);
    const lost = results.findIndex(({ status }) => status === "rejected");
    expect(results[lost]).toMatchObject({ reason: { code: "CommitConflict" } });
    expect(results[1 - lost]).toMatchObject({ status: "fulfilled" });
    const ids = ["one", "two"];
    expect(await backend.threads.get(ids[lost]!)).toBeNull();
    expect(await backend.threads.get(ids[1 - lost]!)).toMatchObject({ revision: 1 });
  });

  it("lets one of two Threads take a checkpoint id, and stores nothing of the other", async () => {
    const one = withMessage(initialBatch("one")), two = withMessage(initialBatch("two"));
    const { results, violations, backend } = await race([one, { ...two, checkpoint: { ...two.checkpoint, id: one.checkpoint.id } }], true);
    expect(violations).toBe(1);
    const lost = results.findIndex(({ status }) => status === "rejected");
    expect(results[lost]).toMatchObject({ reason: { code: "CommitConflict" } });
    const batch = [one, two][lost]!;
    expect(await backend.threads.get(batch.threadId)).toBeNull();
    expect(await backend.commits.lookupCommit(batch.commitId)).toBeNull();
  });

  it("reports a failed look at the receipt instead of a conflict it cannot know", async () => {
    const schema = newSchema(), pool = newPool(), lost = Error("connection lost"), batch = initialBatch();
    let failing = false, reads = 0;
    const backend = await createPostgresqlBackend({
      schema, pool: interceptPool(pool, async (send, sql) => {
        if (failing && sql.includes("INSERT INTO")) throw Object.assign(Error("duplicate"), { code: "23505" });
        if (failing && /SELECT body,fingerprint/.test(sql) && ++reads > 1) throw lost;
        return send();
      }),
    });
    const lease = await backend.ownership.acquire({ threadId: batch.threadId, ownerToken: "owner", ttlMs: 60000 });
    failing = true;
    await expect(backend.commits.commit(batch, lease)).rejects.toBe(lost);
  });

  it("takes the locks of the commit and both Threads of a fork in order, with no statement before its transaction", async () => {
    const schema = newSchema(), log: [string, unknown[] | undefined][] = [];
    const backend = await createPostgresqlBackend({ schema, pool: interceptPool(newPool(), (send, sql, values) => { log.push([sql, values]); return send(); }) });
    const parent = initialBatch("z-parent"), child = initialBatch("a-child");
    child.lineage = { parentThreadId: "z-parent", sourceCheckpointId: parent.checkpoint.id };
    const acquire = (threadId: string) => backend.ownership.acquire({ threadId, ownerToken: "owner", ttlMs: 60000 });
    await backend.commits.commit(parent, await acquire("z-parent"));
    const lease = await acquire("a-child");
    log.length = 0;
    await backend.commits.commit(child, lease);
    expect(log[0]![0]).toMatch(/^BEGIN/);
    expect(log.filter(([sql]) => sql.includes(LOCK))).toEqual([
      [expect.any(String), [[`${schema}:commit:commit-a-child`, `${schema}:thread:a-child`, `${schema}:thread:z-parent`]]],
    ]);
    expect(log.filter(([sql]) => /^BEGIN|^COMMIT/.test(sql))).toHaveLength(2);
  });

  it("does not write a commit that close() overtook", async () => {
    const schema = newSchema(), pool = newPool(), batch = initialBatch();
    const backend = await createPostgresqlBackend({ pool, schema });
    const lease = await backend.ownership.acquire({ threadId: batch.threadId, ownerToken: "owner", ttlMs: 60000 });
    const committing = backend.commits.commit(batch, lease);
    await backend.close();
    await expect(committing).rejects.toMatchObject({ code: "Disposed" });
    const reopened = await createPostgresqlBackend({ pool, schema });
    expect(await reopened.threads.get(batch.threadId)).toBeNull();
  });
});
