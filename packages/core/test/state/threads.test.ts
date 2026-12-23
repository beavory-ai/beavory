import { expect, it } from "vitest";
import { TessarError, fail } from "../../src/errors.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import type { StorageBackend } from "../../src/state/storage-ports.js";
import { ThreadService } from "../../src/state/threads.js";

/** The create pre-check misses the Thread (as if another create committed right after it), and publish can be replaced. */
function racedBackend(backend: StorageBackend, publish = backend.commits.publish): StorageBackend {
  let stale = true;
  return {
    ...backend,
    threads: {
      ...backend.threads,
      get: async (id, options) => {
        if (stale) { stale = false; return null; }
        return backend.threads.get(id, options);
      },
    },
    commits: { ...backend.commits, publish },
  };
}

it.each(["CommitConflict", "OwnershipLost"])("turns %s into RegistrationConflict when the Thread now exists", async (code) => {
  const backend = createMemoryBackend();
  await new ThreadService(backend).create({ id: "taken" });
  const publish = code === "CommitConflict" ? backend.commits.publish : async () => fail(code, "Lease lost");
  const error = await new ThreadService(racedBackend(backend, publish)).create({ id: "taken" }).catch((e: unknown) => e);
  expect(error).toMatchObject({ code: "RegistrationConflict", cause: { code } });
  await backend.close();
});

it("rethrows a commit error unchanged when no Thread has the id", async () => {
  const backend = createMemoryBackend();
  const original = new TessarError("CommitConflict", "Head changed");
  const error = await new ThreadService(racedBackend(backend, async () => { throw original; }))
    .create({ id: "fresh" }).catch((e: unknown) => e);
  expect(error).toBe(original);
  expect(await backend.threads.get("fresh")).toBeNull();
  await backend.close();
});

it("says the id is taken or being created when another owner holds the lease of an unused id", async () => {
  const backend = createMemoryBackend();
  await backend.ownership.acquire({ threadId: "ghost", ownerToken: "other", ttlMs: 60000 });
  const error = await new ThreadService(backend).create({ id: "ghost" }).catch((e: unknown) => e);
  expect(error).toMatchObject({ code: "RegistrationConflict", message: "Thread ID is taken or being created: ghost", cause: { code: "OwnerActive" } });
  expect(await backend.threads.get("ghost", { includeDeleted: true })).toBeNull();
  await backend.close();
});
