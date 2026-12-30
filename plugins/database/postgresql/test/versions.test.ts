import { describe, expect, it } from "vitest";
import { HumanMessage, MessageCodec, type CommitBatch, type RecordEntry } from "@beavory/core";
import { initialBatch } from "@beavory/core/testing/storage-conformance";
import { createPostgresqlBackend } from "../src/backend.js";
import { connectionString, interceptPool, testDatabase } from "./database-fixture.js";

const { newPool, newSchema } = testDatabase();
const message = (index: number) => MessageCodec.encode(new HumanMessage(`message ${index}`, { id: `m${index}` }));
const turn = (index: number, status: "running" | "completed" = "completed"): RecordEntry => ({
  kind: "turns", id: `turn-${index}`, threadId: "t1", data: {
    id: `turn-${index}`, streamId: "s1", scope: {}, index: 0, contextRevision: 1, assistantMessageId: null, status, reason: null,
    usage: null as never, startedAt: "2026-10-15T00:00:00.000Z", endedAt: null, durationMs: null, error: null,
  },
});
const attempt = (id: string): RecordEntry => ({ kind: "model_attempts", id, threadId: "t1", data: { id, streamId: "s1", turnId: "turn-1" } as never });
const TABLES = ["messages", "streams", "turns", "model_attempts", "tool_executions", "interrupts", "checkpoints", "threads", "commits", "sessions"];

/** A Thread holding `count` messages and turns, and the commit that follows. */
async function storedThread(count: number) {
  const pool = newPool(), schema = newSchema(), log: { sql: string; values: unknown[]; rows: number }[] = [];
  const backend = await createPostgresqlBackend({
    schema, pool: interceptPool(pool, async (send, sql, values = []) => {
      const result = await send();
      log.push({ sql, values, rows: result.rows?.length ?? 0 });
      return result;
    }),
  });
  const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
  const indexes = Array.from({ length: count }, (_, index) => index);
  const first: CommitBatch = {
    ...initialBatch(), messages: { keep: 0, append: indexes.map(message), openToolCalls: false }, records: indexes.map((index) => turn(index)),
  };
  await backend.commits.commit(first, lease);
  log.length = 0;
  const commit = (change: Partial<CommitBatch>) => backend.commits.commit({
    ...first, commitId: "commit-2", expectedRevision: 1, records: [],
    checkpoint: { ...first.checkpoint, id: "cp-2", parentCheckpointId: "cp-t1", revision: 2 }, ...change,
  }, lease);
  /** The rows each table got or changed in the transaction of `commit-2`. */
  const written = async () => {
    const counts: Record<string, number> = {};
    for (const table of TABLES) {
      const { rows } = await pool.query(`SELECT count(*)::int AS n FROM "${schema}"."${table}"
        WHERE xmin=(SELECT xmin FROM "${schema}".commits WHERE id='commit-2')`);
      if (rows[0].n) counts[table] = rows[0].n;
    }
    return counts;
  };
  return { pool, schema, backend, log, commit, written };
}

describe.skipIf(!connectionString)("PostgreSQL versions (requires BEAVORY_TEST_POSTGRES_URL)", () => {
  /** One new message, one new and one unchanged record. */
  const measure = async (count: number) => {
    const { backend, log, commit, written } = await storedThread(count);
    await commit({ messages: { keep: count, append: [message(99)], openToolCalls: false }, records: [turn(0), turn(99)] });
    const measured = {
      statements: log.length, read: log.reduce((sum, { rows }) => sum + rows, 0), written: await written(),
      bytes: log.reduce((sum, { values }) => sum + Buffer.byteLength(JSON.stringify(values)), 0),
    };
    expect((await backend.checkpoints.get("cp-2"))!.state.messages).toHaveLength(count + 1);
    return measured;
  };

  it("writes only the new message and record of a commit, whatever the Thread already holds", async () => {
    const measured = await measure(50);
    expect(measured.written).toEqual({ messages: 1, turns: 1, checkpoints: 1, threads: 1, commits: 1 });
    // Each is a round trip: 13 for a commit with one message, 2 for its records, and none to close messages when all are kept.
    expect(measured.statements).toBe(15);
    expect(measured).toEqual(await measure(10));
  });

  it("sends as many statements for many messages and records as for one of each", async () => {
    const statements = async (messages: number, records: RecordEntry[]) => {
      const { log, commit } = await storedThread(3);
      await commit({ messages: { keep: 3, append: Array.from({ length: messages }, (_, index) => message(100 + index)), openToolCalls: false }, records });
      return log.length;
    };
    const one = await statements(1, [turn(99)]);
    expect(await statements(20, [turn(0, "running"), turn(1), turn(98), turn(99), attempt("a"), attempt("b")])).toBe(one);
  });

  it("closes changed records and cut messages, and leaves unchanged ones as they are", async () => {
    const { pool, schema, backend, commit, written } = await storedThread(4);
    await commit({
      messages: { keep: 2, append: [message(9), message(8)], openToolCalls: false },
      records: [turn(0, "running"), turn(1), turn(9), attempt("a")],
    });
    // Two messages and one turn closed, two messages, two turns and one attempt new.
    expect(await written()).toEqual({ messages: 4, turns: 3, model_attempts: 1, checkpoints: 1, threads: 1, commits: 1 });
    expect((await backend.checkpoints.get("cp-2"))!.state.messages.map(({ id }) => id)).toEqual(["m0", "m1", "m9", "m8"]);
    expect((await backend.checkpoints.get("cp-t1"))!.state.messages.map(({ id }) => id)).toEqual(["m0", "m1", "m2", "m3"]);
    expect((await backend.executions.listRecords("turns", "t1")).map(({ id, status }) => [id, status])).toEqual(
      [["turn-0", "running"], ["turn-1", "completed"], ["turn-2", "completed"], ["turn-3", "completed"], ["turn-9", "completed"]]);
    expect(await backend.executions.get("turns", "turn-0", { atCheckpointId: "cp-t1" })).toMatchObject({ status: "completed" });
    const { rows } = await pool.query(`SELECT id,from_revision,to_revision FROM "${schema}".turns WHERE id IN ('turn-0','turn-1') ORDER BY id,from_revision`);
    expect(rows).toEqual([
      { id: "turn-0", from_revision: 1, to_revision: 2 }, { id: "turn-0", from_revision: 2, to_revision: null },
      { id: "turn-1", from_revision: 1, to_revision: null },
    ]);
  });

  it("closes messages and records by index, without reading the others", async () => {
    const { pool, schema, log, commit } = await storedThread(4);
    // Many closed versions beside a few current ones, as a long Thread that was often cut has.
    await pool.query(`INSERT INTO "${schema}".messages(thread_id,id,from_revision,to_revision,position,sort_date,body)
      SELECT 't1','old'||n,1,2,n%50,'','{}' FROM generate_series(1,20000) n`);
    await pool.query(`INSERT INTO "${schema}".turns(thread_id,id,from_revision,sort_date,body) SELECT 't1','other'||n,1,'','{}' FROM generate_series(1,20000) n`);
    await pool.query(`ANALYZE "${schema}".messages; ANALYZE "${schema}".turns`);
    await commit({ messages: { keep: 2, append: [], openToolCalls: false }, records: [turn(0, "running")] });
    const plan = async (part: string) => {
      const statement = log.find(({ sql }) => sql.includes(part))!;
      return JSON.stringify((await pool.query("EXPLAIN (FORMAT JSON) " + statement.sql, statement.values)).rows);
    };
    expect(await plan(`UPDATE "${schema}"."messages"`)).toContain('"Index Name":"messages_position"');
    const records = await plan(`UPDATE "${schema}"."turns"`);
    // The planner may take the index on the Thread and ID or the one on the ID.
    expect(records).toMatch(/"Index Cond":"[^"]*id = \(entry\.id\)/);
    expect(records).not.toContain("Seq Scan");
  });
});
