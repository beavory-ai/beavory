import {
  createThread,
  getThread,
  deleteThread,
  forkThread,
  listThreads,
  renameThread,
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
        setup(beavory) {
          beavory.hook(threadHooks.prepare, (e) => ({
            ...e.payload,
            title: "prepared",
          }));
          beavory.hook(threadHooks.started, () => {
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
it("a fork drops the title, instructions and messages a create-time thread.prepare handler sets, and keeps its source's", async () => {
  const { controller } = await fixture(
    [],
    [
      {
        id: "defaults",
        setup(beavory) {
          beavory.hook(threadHooks.prepare, (e) => ({
            ...e.payload,
            title: "prepared",
            instructions: "prepared",
            messages: [],
          }));
        },
      },
    ],
  );
  try {
    const source = await createThread(controller);
    await renameThread(controller, source.id, "source");
    const fork = await forkThread(controller, source.id);
    expect((await fork.snapshot()).state.metadata.title).toBe("source");
  } finally {
    await controller.dispose();
  }
});
it("fires thread.prepare, thread.started and thread.forked on a fork, and a prepare handler cannot change scope, a supplied id or add keys", async () => {
  const seen: string[] = [];
  let change: ((payload: object) => object) | undefined;
  const { controller } = await fixture(
    [],
    [
      {
        id: "fork-hooks",
        setup(beavory) {
          beavory.hook(threadHooks.prepare, (e) => {
            seen.push(threadHooks.prepare);
            return (change?.(e.payload) ?? { ...e.payload, metadata: { ...e.payload.metadata, prepared: true } }) as typeof e.payload;
          });
          beavory.hook(threadHooks.started, () => { seen.push(threadHooks.started); });
          beavory.hook(threadHooks.forked, () => { seen.push(threadHooks.forked); });
        },
      },
    ],
  );
  try {
    const source = await createThread(controller, { scope: { user: "a" } });
    seen.length = 0;
    const fork = await forkThread(controller, source.id);
    expect(seen).toEqual([threadHooks.prepare, threadHooks.started, threadHooks.forked]);
    expect(fork.scope()).toEqual({ user: "a" });
    expect((await controller.queries.requireThread(fork.id)).metadata).toMatchObject({ prepared: true });
    const before = await listThreads(controller);
    for (const [changed, code] of [
      [(payload: object) => ({ ...payload, scope: { user: "b" } }), "ThreadScopeMismatch"],
      [(payload: object) => ({ ...payload, id: "other" }), "InvalidConfiguration"],
      [(payload: object) => ({ ...payload, extra: "added" }), "InvalidConfiguration"],
    ] as const) {
      change = changed;
      await expect(forkThread(controller, source.id, { id: "supplied" })).rejects.toMatchObject({ code });
    }
    expect(await listThreads(controller)).toEqual(before);
  } finally {
    await controller.dispose();
  }
});
