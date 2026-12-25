import { createTestDatabase } from "./database-fixture.js";
import { expect, it, vi } from "vitest";
import DatabaseSync from "libsql";
import { mkdtemp } from "node:fs/promises";
import { removeSqliteTestDirectory } from "../../../../tests/helpers/sqlite-cleanup.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HumanMessage, MessageCodec, type CommitBatch, type RecordEntry } from "@beavory/core";
import { initialBatch } from "@beavory/core/testing/storage-conformance";
import { ThreadService } from "../../../../packages/core/src/state/threads.js";
import { CommitCoordinator } from "../../../../packages/core/src/state/commit.js";
import { createLibsqlBackend } from "../src/backend.js";

it("stores changed message versions once without losing retry checks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "beavory-versions-")),
    filename = join(directory, "state.db");
  const backend = await createLibsqlBackend({ database: createTestDatabase(filename) });
  try {
    const service = new ThreadService(backend);
    const thread = await service.create({
      messages: Array.from({ length: 100 }, (_, i) =>
        MessageCodec.encode(new HumanMessage(String(i))),
      ),
    });
    await service.rename(thread.id, "one");
    await service.rename(thread.id, "two");
    const checkpoints = await backend.checkpoints.list(thread.id);
    expect(checkpoints.map((cp) => cp.state.messages.length)).toEqual([
      100, 100, 100,
    ]);
    const db = new DatabaseSync(filename);
    try {
      expect((db.prepare("SELECT count(*) n FROM messages").get() as { n: number }).n).toBe(100);
      expect(
        JSON.parse(
          String(
            (db.prepare("SELECT body FROM checkpoints LIMIT 1").get() as { body: string }).body,
          ),
        ).state,
      ).not.toHaveProperty("messages");
    } finally {
      db.close();
    }
    const lease = await backend.ownership.acquire({
      threadId: thread.id,
      ownerToken: "test",
      ttlMs: 60000,
    });
    const cp = checkpoints.at(-1)!;
    const { messages: history, ...state } = cp.state;
    const messages = { keep: 0, append: [...history.slice(1), { ...history[0]!, metadata: { changed: true } }], openToolCalls: false };
    const batch: CommitBatch = {
      commitId: "retry",
      threadId: thread.id,
      expectedRevision: cp.revision,
      checkpoint: {
        ...cp,
        id: "changed",
        parentCheckpointId: cp.id,
        revision: cp.revision + 1,
        state,
      },
      messages,
      records: [],
    };
    const coordinator = new CommitCoordinator(backend);
    const receipt = await coordinator.commit(batch, lease);
    expect(await coordinator.commit(batch, lease)).toEqual(receipt);
    await expect(
      coordinator.commit(
        { ...batch, checkpoint: { ...batch.checkpoint, cause: "Terminal" } },
        lease,
      ),
    ).rejects.toMatchObject({ code: "CommitConflict" });
    expect((await backend.checkpoints.get(cp.id))!.state.messages).toEqual(
      cp.state.messages,
    );
    expect((await backend.checkpoints.get("changed"))!.state.messages).toEqual(
      messages.append,
    );
  } finally {
    await backend.close();
    await removeSqliteTestDirectory(directory);
  }
});

const message = (index: number) => MessageCodec.encode(new HumanMessage(`message ${index}`, { id: `m${index}` }));
const turn = (index: number): RecordEntry => ({
  kind: "turns", id: `turn-${index}`, threadId: "t1", data: {
    id: `turn-${index}`, streamId: "s1", scope: {}, index: 0, contextRevision: 1, assistantMessageId: null, status: "completed", reason: null,
    usage: null as never, startedAt: "2026-10-15T00:00:00.000Z", endedAt: null, durationMs: null, error: null,
  },
});

/** The rows read and written per table, and the bytes bound, by a commit of one message, one new and one unchanged record after `count` of each. */
async function measureCommit(count: number) {
  const database = createTestDatabase(":memory:");
  const backend = await createLibsqlBackend({ database });
  const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
  const indexes = Array.from({ length: count }, (_, index) => index);
  const first = { ...initialBatch(), messages: { keep: 0, append: indexes.map(message), openToolCalls: false }, records: indexes.map(turn) };
  await backend.commits.commit(first, lease);
  const measured = { written: {} as Record<string, number>, read: 0, bytes: 0 };
  const prepare = database.prepare.bind(database);
  // The backend bound the driver's `prepare` when it opened, so measure through a second one.
  vi.spyOn(database, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql), table = /^(?:INSERT INTO|UPDATE|DELETE FROM) (\w+)/.exec(sql)?.[1];
    return new Proxy(statement, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const result: any = Reflect.apply(value, target, args);
          measured.bytes += Buffer.byteLength(JSON.stringify(args));
          if (key === "run") measured.written[table!] = (measured.written[table!] ?? 0) + Number(result.changes);
          else measured.read += key === "all" ? result.length : result ? 1 : 0;
          return result;
        };
      },
    });
  });
  const measuring = await createLibsqlBackend({ database });
  Object.assign(measured, { written: {}, read: 0, bytes: 0 });
  await measuring.commits.commit({
    ...first, commitId: "commit-2", expectedRevision: 1, messages: { keep: count, append: [message(99)], openToolCalls: false }, records: [turn(0), turn(99)],
    checkpoint: { ...first.checkpoint, id: "cp-2", parentCheckpointId: "cp-t1", revision: 2 },
  }, lease);
  expect((await backend.checkpoints.get("cp-2"))!.state.messages).toHaveLength(count + 1);
  return measured;
}

it("writes only the new message and record of a commit, whatever the Thread already holds", async () => {
  const measured = await measureCommit(50);
  expect(measured.written).toEqual({ messages: 1, turns: 1, checkpoints: 1, threads: 1, commits: 1 });
  expect(measured).toEqual(await measureCommit(10));
});
