import type { CommandStartedEvent, Document } from "mongodb";
import { describe, expect, it } from "vitest";
import { HumanMessage, MessageCodec, type CommitBatch, type RecordEntry } from "@beavory/core";
import { initialBatch } from "@beavory/core/testing/storage-conformance";
import { createMongoDBBackend } from "../src/backend.js";
import { TEST_TIMEOUT_MS, testDatabase, uri } from "./database-fixture.js";

const { newClient, newName } = testDatabase();
const OLD_VERSIONS = 1000;
const message = (index: number) => MessageCodec.encode(new HumanMessage(`message ${index}`, { id: `m${index}` }));
const turn = (index: number, status: "running" | "completed" = "completed"): RecordEntry => ({
  kind: "turns", id: `turn-${index}`, threadId: "t1", data: {
    id: `turn-${index}`, streamId: "s1", scope: {}, index: 0, contextRevision: 1, assistantMessageId: null, status, reason: null,
    usage: null as never, startedAt: "2026-10-15T00:00:00.000Z", endedAt: null, durationMs: null, error: null,
  },
});
const attempt = (id: string): RecordEntry => ({ kind: "model_attempts", id, threadId: "t1", data: { id, streamId: "s1", turnId: "turn-1" } as never });

/** A Thread holding `count` messages and turns, and the commit that follows. */
async function storedThread(count: number) {
  const client = newClient({ monitorCommands: true }), database = client.db(newName());
  const backend = await createMongoDBBackend({ database });
  const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
  const indexes = Array.from({ length: count }, (_, index) => index);
  const first: CommitBatch = {
    ...initialBatch(), messages: { keep: 0, append: indexes.map(message), openToolCalls: false }, records: indexes.map((index) => turn(index)),
  };
  await backend.commits.commit(first, lease);
  const log: Document[] = [];
  let read = 0;
  client.on("commandStarted", ({ command }: CommandStartedEvent) => log.push(command));
  client.on("commandSucceeded", ({ reply }) => { read += (reply as Document).cursor?.firstBatch?.length ?? 0; });
  const commit = (change: Partial<CommitBatch>) => backend.commits.commit({
    ...first, commitId: "commit-2", expectedRevision: 1, records: [],
    checkpoint: { ...first.checkpoint, id: "cp-2", parentCheckpointId: "cp-t1", revision: 2 }, ...change,
  }, lease);
  return { database, backend, log, commit, read: () => read };
}
/** The documents each collection got inserted by the logged commands. */
const inserted = (log: Document[]) => Object.fromEntries(log.filter(({ insert }) => insert).map(({ insert, documents }) => [insert + ":" + (documents[0].kind ?? ""), documents.length]));

describe.skipIf(!uri)("MongoDB versions (requires BEAVORY_TEST_MONGODB_URL)", { timeout: TEST_TIMEOUT_MS }, () => {
  /** One new message, one new and one unchanged record. */
  const measure = async (count: number) => {
    const { backend, log, commit, read } = await storedThread(count);
    await commit({ messages: { keep: count, append: [message(99)], openToolCalls: false }, records: [turn(0), turn(99)] });
    const measured = {
      commands: log.map((command) => Object.keys(command)[0]), read: read(), inserted: inserted(log),
      // Without the session, cluster time and lease times, whose size varies.
      bytes: log.reduce((sum, { documents, updates, filter }) => sum + Buffer.byteLength(JSON.stringify([documents, updates, filter])), 0),
    };
    expect((await backend.checkpoints.get("cp-2"))!.state.messages).toHaveLength(count + 1);
    return measured;
  };

  it("writes only the new message and record of a commit, whatever the Thread already holds", async () => {
    const measured = await measure(50);
    expect(measured.inserted).toEqual({ "versions:messages": 1, "versions:turns": 1, "checkpoints:": 1, "commits:": 1 });
    // Each is a round trip: 11 for a commit with one message, 2 for its records, and none to close messages when all are kept.
    expect(measured.commands).toEqual([
      "find", "update", "find", "find", "find", "insert", "insert", "find", "insert", "update", "insert", "update", "commitTransaction",
    ]);
    const { bytes, ...rest } = await measure(10);
    expect({ ...measured, bytes: 0 }).toEqual({ ...rest, bytes: 0 });
    // Only the digits of the number of messages differ.
    expect(Math.abs(measured.bytes - bytes)).toBeLessThan(10);
  });

  it("sends as many commands for many messages and records as for one of each", async () => {
    const commands = async (messages: number, records: RecordEntry[]) => {
      const { log, commit } = await storedThread(3);
      await commit({ messages: { keep: 2, append: Array.from({ length: messages }, (_, index) => message(100 + index)), openToolCalls: false }, records });
      return log.length;
    };
    const one = await commands(1, [turn(0, "running")]);
    expect(await commands(20, [turn(0, "running"), turn(1, "running"), turn(2), turn(98), turn(99), attempt("a"), attempt("b")])).toBe(one);
  });

  it("closes changed records and cut messages, and leaves unchanged ones as they are", async () => {
    const { database, backend, log, commit } = await storedThread(4);
    await commit({
      messages: { keep: 2, append: [message(9), message(3)], openToolCalls: false },
      records: [turn(0, "running"), turn(1), turn(9), attempt("a")],
    });
    expect(inserted(log)).toEqual({ "versions:messages": 2, "versions:turns": 3, "checkpoints:": 1, "commits:": 1 });
    expect((await backend.checkpoints.get("cp-2"))!.state.messages.map(({ id }) => id)).toEqual(["m0", "m1", "m9", "m3"]);
    expect((await backend.checkpoints.get("cp-t1"))!.state.messages.map(({ id }) => id)).toEqual(["m0", "m1", "m2", "m3"]);
    expect((await backend.executions.listRecords("turns", "t1")).map(({ id, status }) => [id, status])).toEqual(
      [["turn-0", "running"], ["turn-1", "completed"], ["turn-2", "completed"], ["turn-3", "completed"], ["turn-9", "completed"]]);
    expect(await backend.executions.get("turns", "turn-0", { atCheckpointId: "cp-t1" })).toMatchObject({ status: "completed" });
    const rows = await database.collection("versions").find({ id: { $in: ["turn-0", "turn-1", "m1", "m2", "m3"] } }).sort({ id: 1, fromRevision: 1 }).toArray();
    expect(rows.map(({ id, fromRevision, toRevision }) => [id, fromRevision, toRevision])).toEqual(
      [["m1", 1, null], ["m2", 1, 2], ["m3", 1, 2], ["m3", 2, null], ["turn-0", 1, 2], ["turn-0", 2, null], ["turn-1", 1, null]]);
  });

  it("finds messages and records by index, without reading closed versions or other records", async () => {
    const { database, log, commit } = await storedThread(4);
    // Many closed versions beside a few current ones, as a long Thread that was often cut has, also of the record itself.
    const row = (kind: string, id: string, index: number, toRevision: number | null) => ({
      _id: `${kind}-${id}-${index}` as never, threadId: "t1", kind, id, fromRevision: -index - 1, toRevision, position: index % 50, sortDate: "", body: "{}",
    });
    const indexes = Array.from({ length: OLD_VERSIONS }, (_, index) => index);
    await database.collection("versions").insertMany([
      ...indexes.map((index) => row("messages", "old" + index, index, 1)), ...indexes.map((index) => row("turns", "other" + index, index, null)),
      ...indexes.map((index) => row("turns", "turn-0", index, 1)),
    ]);
    log.length = 0;
    await commit({ messages: { keep: 2, append: [], openToolCalls: false }, records: [turn(0, "running"), attempt("a")] });
    const examined = async (command: Document) => {
      const { executionStats: { totalDocsExamined, totalKeysExamined, executionStages }, queryPlanner } = await database.command({ explain: command, verbosity: "executionStats" });
      return { totalDocsExamined, totalKeysExamined, plan: JSON.stringify([queryPlanner.winningPlan, executionStages]) };
    };
    // The commit has closed the messages, so ask for those still current: the plan is the same.
    const close = log.find(({ update, updates }) => update === "versions" && updates[0].q.position)!;
    const messages = await examined({ update: "versions", updates: [{ ...close.updates[0], q: { ...close.updates[0].q, position: { $gte: 0 } } }] });
    expect(messages.plan).toContain("threadId_1_kind_1_toRevision_1_position_1");
    expect(messages.totalDocsExamined).toBe(2);
    expect(messages.totalKeysExamined).toBeLessThan(5);
    const lookup = log.find(({ find, filter }) => find === "versions" && filter.$or)!;
    const records = await examined({ find: "versions", filter: lookup.filter, projection: lookup.projection });
    expect(records.plan).toContain("kind_1_id_1_toRevision_1");
    expect(records.totalDocsExamined).toBe(2);
    expect(records.totalKeysExamined).toBeLessThan(8);
  });

  it("finds an Agent's waiting executions by index, however many ended before", async () => {
    const { database } = await storedThread(1);
    await database.collection("versions").insertMany(Array.from({ length: OLD_VERSIONS }, (_, index) => ({
      _id: `stream-${index}` as never, threadId: "t1", kind: "streams", id: "s" + index, agentId: "busy", status: index === 5 ? "suspended" : "completed",
      fromRevision: 1, toRevision: null, position: 0, sortDate: String(index).padStart(6, "0"), body: "{}",
    })));
    for (const [status, index] of [[{ status: "suspended" }, "agentId_1_toRevision_1_status_1_sortDate_-1_id_-1"], [{}, "agentId_1_toRevision_1_sortDate_-1_id_-1"]] as const) {
      const { executionStats, queryPlanner } = await database.command({
        explain: { find: "versions", filter: { agentId: "busy", toRevision: null, ...status }, sort: { sortDate: -1, id: -1 }, limit: 1 }, verbosity: "executionStats",
      });
      expect(JSON.stringify(queryPlanner.winningPlan)).toContain(index);
      expect(executionStats.totalKeysExamined).toBeLessThan(5);
    }
  });
});
