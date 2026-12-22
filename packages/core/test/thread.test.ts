import {
  createThread,
  getThread,
  deleteThread,
  forkThread,
} from "../src/state/thread-operations.js";
import { thread as threadHooks } from "../src/index.js";
import { expect, it } from "vitest";
import { HumanMessage, MessageCodec } from "../src/index.js";
import { MockRuntime } from "../src/testing/mock-runtime.js";
import { ThreadService } from "../src/state/threads.js";
import { fixture, fixtureRef } from "./test-fixture.js";
it.each(["stream", "rename"] as const)("reads the latest head after acquiring the %s lease", async (operation) => {
  const h = await MockRuntime.create({ modelScripts: [{ text: "answer" }] });
  try {
    const thread = await h.createThread();
    const threads = new ThreadService(h.backend);
    const acquire = h.backend.ownership.acquire;
    h.backend.ownership.acquire = async (request) => {
      h.backend.ownership.acquire = acquire;
      await threads.rename(thread.id, "concurrent update");
      return acquire(request);
    };
    if (operation === "stream") {
      const input = MessageCodec.encode(new HumanMessage("ask"));
      const stream = h.admit({ kind: "input", threadId: thread.id, model: h.provider.ref, input: [input] });
      await h.collect(stream);
    } else {
      await threads.rename(thread.id, "final update");
    }
    expect((await h.checkpoint(thread.id)).state.metadata.title).toBe(
      operation === "stream" ? "concurrent update" : "final update",
    );
  } finally { await h.dispose(); }
});
it("binds queries and mutations to actual Thread scope and exposes committed trace", async () => {
  const { controller } = await fixture();
  try {
    const thread = await createThread(controller, {
      scope: { user: "a" },
      title: "one",
    });
    expect(
      await getThread(controller, thread.id, { scope: { user: "b" } }),
    ).toBeNull();
    await expect(
      deleteThread(controller, thread.id, { scope: { user: "b" } }),
    ).rejects.toMatchObject({ code: "ThreadNotFound" });
    const stream = thread.stream({
      input: new HumanMessage("hello"),
      model: fixtureRef,
    });
    for await (const _ of stream) {
    }
    const rows = await thread.listStreams();
    expect(rows.items).toHaveLength(1);
    const turns = await thread.listTurns();
    expect(turns.items).toHaveLength(1);
    expect((await thread.listTurns({ status: "completed" })).items).toHaveLength(1);
    expect(
      (await thread.listModelAttempts()).items,
    ).toHaveLength(1);
    expect(
      (await thread.listToolExecutions()).items,
    ).toHaveLength(0);
    for (const method of ["listStreams", "listTurns", "listModelAttempts", "listToolExecutions"] as const) {
      for (const invalid of ["old-id", null, [], { turnId: "old-id" }, { status: 1 }, { cursor: 1 }]) {
        expect(() => thread[method](invalid as never)).toThrow(/optional object/);
      }
    }
    expect((await thread.getHistory()).items).toHaveLength(2);
    const fork = await forkThread(controller, thread.id);
    expect((await fork.getHistory()).items).toHaveLength(2);
    expect((await fork.listStreams()).items).toHaveLength(0);
    await thread.dispose();
    expect(await getThread(controller, thread.id)).not.toBeNull();
  } finally {
    await controller.dispose();
  }
});
it("runs Thread lifecycle hooks and prevents execution from disposed handles", async () => {
  const seen: string[] = [];
  const { controller } = await fixture(
    [],
    [
      {
        id: "lifecycle",
        setup(tessar) {
          tessar.hook(threadHooks.prepare, (e) => ({
            ...e.payload,
            title: "prepared",
          }));
          tessar.hook(threadHooks.started, () => {
            seen.push("started");
          });
        },
      },
    ],
  );
  try {
    const thread = await createThread(controller);
    expect((await thread.snapshot()).state.metadata.title).toBe("prepared");
    await thread.dispose();
    expect(seen).toEqual(["started"]);
    expect(await controller.queries.getThread(thread.id)).not.toBeNull();
    expect(() =>
      thread.stream({ input: new HumanMessage("ask"), model: fixtureRef }),
    ).toThrow();
  } finally {
    await controller.dispose();
  }
});
