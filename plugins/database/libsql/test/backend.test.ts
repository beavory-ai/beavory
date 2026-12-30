import { createTestDatabase } from "./database-fixture.js";
import { removeSqliteTestDirectory as rm } from "../../../../tests/helpers/sqlite-cleanup.js";
import {
  createThread,
  deleteThread,
} from "../../../../packages/core/src/state/thread-operations.js";
import { expect, it, vi } from "vitest";
import DatabaseSync from "libsql";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  storageConformance,
  initialBatch,
} from "@beavory/core/testing/storage-conformance";
import { HumanMessage, MessageCodec } from "@beavory/core";
import { MockRuntime } from "../../../../packages/core/src/testing/mock-runtime.js";
import { CommitCoordinator } from "../../../../packages/core/src/state/commit.js";
import { createLibsqlBackend } from "../src/backend.js";
storageConformance("sqlite", async () =>
  createLibsqlBackend({ database: createTestDatabase(":memory:") }),
);
it("rolls back the commit when a lease expires during SQLite writes", async () => {
  const batch = initialBatch();
  const prepare = DatabaseSync.prototype.prepare;
  let reachedHeadWrite = false;
  const slow = vi
    .spyOn(DatabaseSync.prototype, "prepare")
    .mockImplementation(function (this: DatabaseSync.Database, sql) {
      if (sql.startsWith("INSERT INTO threads")) {
        reachedHeadWrite = true;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
      }
      return prepare.call(this, sql);
    });
  const backend = await createLibsqlBackend({ database: createTestDatabase(":memory:") });
  const lease = await backend.ownership.acquire({ threadId: batch.threadId, ownerToken: "slow", ttlMs: 500 });
  try {
    await expect(
      backend.commits.commit(batch, lease),
    ).rejects.toMatchObject({ code: "OwnershipLost" });
    expect(reachedHeadWrite).toBe(true);
    expect(await backend.threads.get(batch.threadId)).toBeNull();
    expect(await backend.checkpoints.get(batch.checkpoint.id)).toBeNull();
    expect(await backend.commits.lookupCommit(batch.commitId)).toBeNull();
  } finally {
    slow.mockRestore();
    await backend.close();
  }
});
it("does not write a commit that close() overtook", async () => {
  const database = createTestDatabase(":memory:");
  const backend = await createLibsqlBackend({ database });
  const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
  const committing = backend.commits.commit(initialBatch(), lease);
  await backend.close();
  await expect(committing).rejects.toMatchObject({ code: "Disposed" });
  expect(database.prepare("SELECT id FROM threads").all()).toEqual([]);
});
it("reopens committed state and fences independently connected owners", async () => {
  const path = await mkdtemp(join(tmpdir(), "beavory-"));
  const filename = join(path, "state.db"),
    a = await createLibsqlBackend({ database: createTestDatabase(filename) }),
    b = await createLibsqlBackend({ database: createTestDatabase(filename) });
  try {
    const lease = await a.ownership.acquire({
      threadId: "t1",
      ownerToken: "a",
      ttlMs: 60000,
    });
    await expect(
      b.ownership.acquire({ threadId: "t1", ownerToken: "b", ttlMs: 60000 }),
    ).rejects.toMatchObject({ code: "OwnerActive" });
    await new CommitCoordinator(a).commit(initialBatch(), lease);
    expect(await b.threads.get("t1")).toMatchObject({ revision: 1 });
    await a.ownership.release(lease);
    const next = await b.ownership.acquire({
      threadId: "t1",
      ownerToken: "b",
      ttlMs: 60000,
    });
    expect(next.fencingToken).toBeGreaterThan(lease.fencingToken);
  } finally {
    await a.close();
    await b.close();
  }
  const reopened = await createLibsqlBackend({ database: createTestDatabase(filename) });
  try {
    expect(await reopened.checkpoints.get("cp-t1")).toMatchObject({
      revision: 1,
    });
  } finally {
    await reopened.close();
    await rm(path, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

it("persists Session CAS, validates scope/Agent identity, and clears all deleted selections", async () => {
  const backend = await createLibsqlBackend({ database: createTestDatabase(":memory:") });
  const h = await MockRuntime.create({ backend });
  try {
    const a = await h.controller.createSession({ scope: { user: "a" } }),
      b = await h.controller.createSession({ scope: { user: "a" } });
    const thread = await a.thread.create();
    await b.thread.switch(thread.id);
    const stale = (await h.controller.getSession(a.id))!;
    const other = await createThread(h.controller, { scope: { user: "a" } });
    await a.thread.switch(other.id);
    expect(
      await stale.thread.switch(thread.id).then(
        () => null,
        (e) => e.code,
      ),
    ).toBe("CommitConflict");
    expect(
      await h.controller.getSession(a.id, { scope: { user: "b" } }),
    ).toBeNull();
    const row = (await backend.sessions.get(a.id))!;
    await backend.sessions.compareAndSet(
      {
        ...row,
        id: "other-agent",
        agentId: "other",
        revision: 1,
        selectedThreadId: null,
      },
      0,
    );
    expect(
      await h.controller.getSession("other-agent").then(
        () => null,
        (e) => e.code,
      ),
    ).toBe("SessionAgentMismatch");
    await a.thread.switch(thread.id);
    await deleteThread(h.controller, thread.id);
    expect((await backend.sessions.get(a.id))?.selectedThreadId).toBeNull();
    expect((await backend.sessions.get(b.id))?.selectedThreadId).toBeNull();
  } finally {
    await h.dispose();
  }
});

it("stays open when a Controller is disposed, rejects calls once closed and reopens over the same database", async () => {
  const database = createTestDatabase(":memory:");
  const backend = await createLibsqlBackend({ database });
  const h = await MockRuntime.create({ backend });
  const thread = await h.createThread();
  await h.dispose();
  expect(await backend.threads.get(thread.id)).toMatchObject({ id: thread.id });
  await backend.close();
  await expect(backend.threads.get(thread.id)).rejects.toMatchObject({ code: "Disposed" });
  const reopened = await createLibsqlBackend({ database });
  try {
    expect(await reopened.threads.get(thread.id)).toMatchObject({ id: thread.id });
  } finally {
    await reopened.close();
  }
});

it("refuses a message ID the Thread keeps already as a conflict", async () => {
  const backend = await createLibsqlBackend({ database: createTestDatabase(":memory:") });
  const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
  const first = initialBatch(), message = MessageCodec.encode(new HumanMessage("one", { id: "m1" })), { checkpoint } = first;
  first.messages = { keep: 0, append: [message], openToolCalls: false };
  await backend.commits.commit(first, lease);
  await expect(backend.commits.commit({
    ...first, commitId: "again", expectedRevision: 1, messages: { keep: 1, append: [message], openToolCalls: false },
    checkpoint: { ...checkpoint, id: "cp-again", parentCheckpointId: checkpoint.id, revision: 2 },
  }, lease)).rejects.toMatchObject({ name: "BeavoryError", code: "CommitConflict" });
  expect(await backend.threads.get("t1")).toMatchObject({ revision: 1 });
});

it("rejects unknown record kinds before using them as table names", async () => {
  const backend = await createLibsqlBackend({ database: createTestDatabase(":memory:") });
  const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
  await new CommitCoordinator(backend).commit(initialBatch(), lease);
  await expect(backend.executions.listRecords("missing" as "streams", "t1"))
    .rejects.toMatchObject({ code: "InvalidConfiguration" });
  const batch = initialBatch("t2");
  batch.records = [{ kind: "threads" as "streams", id: "r1", threadId: "t2", data: { id: "r1" } as never }];
  const other = await backend.ownership.acquire({ threadId: "t2", ownerToken: "owner", ttlMs: 60000 });
  await expect(backend.commits.commit(batch, other)).rejects.toMatchObject({ code: "InvalidConfiguration" });
  expect(await backend.threads.get("t2")).toBeNull();
});
