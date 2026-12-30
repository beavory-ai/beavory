import { ClientSession, Collection, MongoServerError, type Db } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommitBatch, MessageData, StorageBackend } from "@beavory/core";
import { initialBatch } from "@beavory/core/testing/storage-conformance";
import { ThreadService } from "../../../../packages/core/src/state/threads.js";
import { createMongoDBBackend } from "../src/backend.js";
import { TEST_TIMEOUT_MS, testDatabase, uri } from "./database-fixture.js";

const { newClient, newName, newDatabase } = testDatabase();
const message = (id: string): MessageData => ({ schemaVersion: 1, id, role: "user", content: [{ type: "text", text: id }] });
const withMessage = (batch: CommitBatch): CommitBatch => ({ ...batch, messages: { keep: 0, append: [message("m")], openToolCalls: false } });
const receiptOf = (batch: CommitBatch) => ({ commitId: batch.commitId, threadId: batch.threadId, revision: 1, checkpointId: batch.checkpoint.id });
const acquire = (backend: StorageBackend, threadId: string) => backend.ownership.acquire({ threadId, ownerToken: "owner", ttlMs: 60000 });
afterEach(() => { vi.restoreAllMocks(); });

/** Holds the first `count` transactions back until all of them have looked for their receipt. */
function meetAfterReceipt(count: number) {
  const updateOne = Collection.prototype.updateOne;
  let arrived = 0, release = () => { };
  const all = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(Collection.prototype, "updateOne").mockImplementation(async function (this: Collection, ...args) {
    if (this.collectionName === "leases" && args[2]?.session && arrived < count) {
      if (++arrived === count) release();
      await all;
    }
    return updateOne.apply(this, args);
  });
  return () => arrived;
}

const HIDDEN = ["commits", "threads", "checkpoints"];
/**
 * What a transaction reads through `findOne` in the `HIDDEN` collections is missing, as if it had been stored a moment later.
 * With `lost`, looking for a receipt after the transaction fails.
 */
function hideFromTransactions(lost?: Error) {
  const findOne = Collection.prototype.findOne;
  vi.spyOn(Collection.prototype, "findOne").mockImplementation(async function (this: Collection, ...args) {
    if (lost && this.collectionName === "commits" && !args[1]?.session) throw lost;
    return args[1]?.session && HIDDEN.includes(this.collectionName) ? null : findOne.apply(this, args) as never;
  });
}

describe.skipIf(!uri)("MongoDB commits (requires BEAVORY_TEST_MONGODB_URL)", { timeout: TEST_TIMEOUT_MS }, () => {
  /** Commits each batch at once, every one on a client of its own. */
  async function race(batches: CommitBatch[]) {
    const name = newName(), backends: StorageBackend[] = [];
    for (const _ of batches) backends.push(await createMongoDBBackend({ database: newClient().db(name) }));
    const leases = new Map<string, Awaited<ReturnType<typeof acquire>>>();
    for (const { threadId } of batches) if (!leases.has(threadId)) leases.set(threadId, await acquire(backends[0]!, threadId));
    const arrived = meetAfterReceipt(batches.length);
    const results = await Promise.allSettled(batches.map((batch, index) => backends[index]!.commits.commit(batch, leases.get(batch.threadId)!)));
    expect(arrived()).toBe(batches.length);
    return { results, backend: backends[0]! };
  }

  it.each([["a message", withMessage(initialBatch())], ["no message", initialBatch()]])(
    "gives two clients the same receipt for the same commit with %s sent at once", async (_name, batch) => {
      const { results, backend } = await race([batch, batch]);
      expect(results).toEqual([{ status: "fulfilled", value: receiptOf(batch) }, { status: "fulfilled", value: receiptOf(batch) }]);
      expect(await backend.checkpoints.list(batch.threadId)).toHaveLength(1);
    });

  it("rejects the loser of two clients that send different payloads under one commitId", async () => {
    const batches = [initialBatch("one"), { ...withMessage(initialBatch("two")), commitId: initialBatch("one").commitId }];
    const { results, backend } = await race(batches);
    const lost = results.findIndex(({ status }) => status === "rejected");
    expect(results[lost]).toMatchObject({ reason: { code: "CommitConflict" } });
    expect(results[1 - lost]).toMatchObject({ status: "fulfilled" });
    expect(await backend.threads.get(batches[lost]!.threadId)).toBeNull();
    expect(await backend.checkpoints.get(batches[lost]!.checkpoint.id)).toBeNull();
    expect(await backend.threads.get(batches[1 - lost]!.threadId)).toMatchObject({ revision: 1 });
  });

  it("lets one of two Threads take a checkpoint id, and stores nothing of the other", async () => {
    const one = withMessage(initialBatch("one")), two = withMessage(initialBatch("two"));
    const { results, backend } = await race([one, { ...two, checkpoint: { ...two.checkpoint, id: one.checkpoint.id } }]);
    const lost = results.findIndex(({ status }) => status === "rejected");
    expect(results[lost]).toMatchObject({ reason: { code: "CommitConflict" } });
    expect(results[1 - lost]).toMatchObject({ status: "fulfilled" });
    const batch = [one, two][lost]!;
    expect(await backend.threads.get(batch.threadId)).toBeNull();
    expect(await backend.commits.lookupCommit(batch.commitId)).toBeNull();
  });

  describe("a duplicate key", () => {
    async function stored(database: Db, batch: CommitBatch) {
      const backend = await createMongoDBBackend({ database }), lease = await acquire(backend, batch.threadId);
      await backend.commits.commit(batch, lease);
      return { backend, lease };
    }

    it.each([["a message", withMessage(initialBatch())], ["no message", initialBatch()]])(
      "of a stored commit with %s returns its receipt", async (_name, batch) => {
        const { backend, lease } = await stored(newDatabase(), batch);
        hideFromTransactions();
        expect(await backend.commits.commit(batch, lease)).toEqual(receiptOf(batch));
      });

    it("of another payload is a conflict, and so is one without any receipt", async () => {
      const batch = withMessage(initialBatch());
      const { backend, lease } = await stored(newDatabase(), batch);
      hideFromTransactions();
      await expect(backend.commits.commit({ ...batch, messages: { ...batch.messages, openToolCalls: true } }, lease)).rejects.toMatchObject({ code: "CommitConflict" });
      await expect(backend.commits.commit({ ...batch, commitId: "other" }, lease)).rejects.toMatchObject({ code: "CommitConflict" });
    });

    it("is not called a conflict when the look at the receipt fails", async () => {
      const batch = initialBatch(), lost = Error("connection lost");
      const { backend, lease } = await stored(newDatabase(), batch);
      hideFromTransactions(lost);
      await expect(backend.commits.commit(batch, lease)).rejects.toBe(lost);
    });
  });

  it.each(["TransientTransactionError", "UnknownTransactionCommitResult"])(
    "returns the first receipt when a commit that reached the server is reported as %s", async (label) => {
      const batch = withMessage(initialBatch()), backend = await createMongoDBBackend({ database: newDatabase() });
      const lease = await acquire(backend, batch.threadId), commitTransaction = ClientSession.prototype.commitTransaction;
      let calls = 0;
      vi.spyOn(ClientSession.prototype, "commitTransaction").mockImplementation(async function (this: ClientSession, ...args) {
        await commitTransaction.apply(this, args);
        if (++calls === 1) {
          const error = new MongoServerError({ message: "answer lost" });
          error.addErrorLabel(label);
          throw error;
        }
      });
      expect(await backend.commits.commit(batch, lease)).toEqual(receiptOf(batch));
      expect(calls).toBe(2);
      expect((await backend.checkpoints.get(batch.checkpoint.id))!.state.messages).toHaveLength(1);
    });

  it("sends nothing before its one transaction, also for a fork", async () => {
    const client = newClient({ monitorCommands: true }), backend = await createMongoDBBackend({ database: client.db(newName()) });
    const parent = initialBatch("parent"), child = initialBatch("child");
    child.lineage = { parentThreadId: "parent", sourceCheckpointId: parent.checkpoint.id };
    await backend.commits.commit(parent, await acquire(backend, "parent"));
    const lease = await acquire(backend, "child"), commands: { name: string; start?: boolean; txn?: unknown }[] = [];
    client.on("commandStarted", ({ commandName, command }) => commands.push({ name: commandName, start: command.startTransaction, txn: command.txnNumber }));
    await backend.commits.commit(child, lease);
    expect(commands[0]!.start).toBe(true);
    expect(commands.filter(({ start }) => start)).toHaveLength(1);
    expect(commands.filter(({ txn }) => txn === undefined)).toEqual([]);
    expect(commands.at(-1)!.name).toBe("commitTransaction");
  });

  it("refuses a fork whose parent is purged after its transaction began", async () => {
    const name = newName(), backend = await createMongoDBBackend({ database: newClient().db(name) });
    const other = new ThreadService(await createMongoDBBackend({ database: newClient().db(name) })), parent = await other.create();
    const child = { ...initialBatch("child"), lineage: { parentThreadId: parent.id, sourceCheckpointId: parent.currentCheckpointId } };
    const lease = await acquire(backend, "child"), updateOne = Collection.prototype.updateOne;
    let purged = false;
    vi.spyOn(Collection.prototype, "updateOne").mockImplementation(async function (this: Collection, ...args) {
      if (!purged && args[2]?.session && args[0]._id as unknown === "child") {
        purged = true;
        await other.delete(parent.id);
        await other.purge(parent.id);
      }
      return updateOne.apply(this, args);
    });
    await expect(backend.commits.commit(child, lease)).rejects.toMatchObject({ code: "ThreadNotFound" });
    expect(purged).toBe(true);
    expect(await backend.threads.get("child")).toBeNull();
  });

  it("does not write a commit that close() overtook", async () => {
    const database = newDatabase(), batch = initialBatch(), backend = await createMongoDBBackend({ database });
    const committing = acquire(backend, batch.threadId).then((lease) => {
      const result = backend.commits.commit(batch, lease);
      return backend.close().then(() => result);
    });
    await expect(committing).rejects.toMatchObject({ code: "Disposed" });
    expect(await (await createMongoDBBackend({ database })).threads.get(batch.threadId)).toBeNull();
  });
});
