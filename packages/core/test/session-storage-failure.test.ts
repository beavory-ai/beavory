import { expect, it, vi } from "vitest";
import { BeavoryError } from "../src/index.js";
import { createMemoryBackend } from "../src/state/memory-backend.js";
import { fixture } from "./test-fixture.js";

it.each([
  ["StorageUnavailable", "MessageCommitted"],
  ["CommitConflict", "MessageCommitted"],
  ["OwnershipLost", "MessageCommitted"],
  ["StorageUnavailable", "Terminal"],
])(
  "keeps the Session snapshot consistent with storage after %s on a %s commit",
  async (code, cause) => {
    const backend = createMemoryBackend();
    let failed = false;
    const commit = backend.commits.commit.bind(backend.commits);
    backend.commits.commit = async (batch, lease) => {
      if (batch.checkpoint.cause === cause && batch.messages.keep + batch.messages.append.length > 1) {
        failed = true;
        throw new BeavoryError(code, "storage went away");
      }
      return commit(batch, lease);
    };
    const { controller } = await fixture(
      [{ text: "answer" }],
      [], { state: async () => backend },
    );
    try {
      const session = await controller.createSession();
      const thread = await session.thread.create();
      await session.followUp("work");
      await vi.waitFor(() => expect(failed && session.isIdle()).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 20));
      const stored = await backend.executions.get(
        "streams",
        (await backend.threads.get(thread.id))!.activeStreamId!,
      );
      expect(stored!.status).toBe("running");
      expect(session.isIdle()).toBe(true);
      expect(session.state.get()).toMatchObject({ status: "interrupted", error: { code } });
    } finally {
      await controller.dispose();
    }
  },
);
