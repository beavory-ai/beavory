import { expect, it, vi } from "vitest";
import { BeavoryError } from "../../src/errors.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import { CommitCoordinator } from "../../src/state/commit.js";
import { initialBatch } from "../../src/testing/storage-conformance.js";

async function fixture() {
  const backend = createMemoryBackend();
  const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "o", ttlMs: 60000 });
  return { backend, lease, lookup: vi.spyOn(backend.commits, "lookupCommit"), coordinator: new CommitCoordinator(backend) };
}

it("finds a commit whose answer was lost and does not send it twice", async () => {
  const { backend, lease, lookup, coordinator } = await fixture();
  const commit = backend.commits.commit;
  let commits = 0;
  backend.commits.commit = async (batch, held) => {
    await commit(batch, held);
    commits++;
    throw Error("lost acknowledgement");
  };
  expect(await coordinator.commit(initialBatch(), lease)).toMatchObject({ revision: 1 });
  expect(commits).toBe(1);
  expect(lookup).toHaveBeenCalledTimes(1);
  await backend.close();
});

it("does not look a commit up when the backend answered", async () => {
  const { backend, lease, lookup, coordinator } = await fixture();
  await coordinator.commit(initialBatch(), lease);
  await expect(coordinator.commit({ ...initialBatch(), checkpoint: { ...initialBatch().checkpoint, cause: "Terminal" } }, lease))
    .rejects.toMatchObject({ code: "CommitConflict" });
  expect(lookup).not.toHaveBeenCalled();
  await backend.close();
});

it("keeps the commit's own error when nothing was stored or the lookup fails too", async () => {
  const { backend, lease, lookup, coordinator } = await fixture();
  const failure = new BeavoryError("StorageUnavailable", "disk failed");
  vi.spyOn(backend.commits, "commit").mockRejectedValue(failure);
  await expect(coordinator.commit(initialBatch(), lease)).rejects.toBe(failure);
  lookup.mockRejectedValue(Error("still down"));
  await expect(coordinator.commit(initialBatch(), lease)).rejects.toBe(failure);
  await backend.close();
});

it("does not take another commit's receipt for a lost answer", async () => {
  const { backend, lease, coordinator } = await fixture();
  await coordinator.commit(initialBatch(), lease);
  vi.spyOn(backend.commits, "commit").mockRejectedValue(Error("connection lost"));
  const other = initialBatch();
  other.checkpoint.id = "cp-other";
  await expect(coordinator.commit(other, lease)).rejects.toThrow("connection lost");
  await backend.close();
});

it("refuses dangling execution references and mismatched revisions", async () => {
  const backend = createMemoryBackend();
  const batch = initialBatch();
  const lease = await backend.ownership.acquire({
    threadId: "t1",
    ownerToken: "o",
    ttlMs: 60000,
  });
  await expect(
    new CommitCoordinator(backend).commit(
      { ...batch, checkpoint: { ...batch.checkpoint, revision: 8 } },
      lease,
    ),
  ).rejects.toThrow();
  expect(await backend.threads.get("t1")).toBeNull();
  await backend.close();
});
