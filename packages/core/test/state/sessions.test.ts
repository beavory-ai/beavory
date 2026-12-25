import {
  createThread,
  listThreads,
  getThread,
} from "../../src/state/thread-operations.js";
import { expect, it } from "vitest";
import { MockRuntime } from "../../src/testing/mock-runtime.js";
import { session as sessionHooks, thread as threadHooks } from "../../src/events/type.js";

it("allows retrying Session creation when initial Thread preparation fails", async () => {
  let failPreparation = true;
  const created: (string | null)[] = [];
  const h = await MockRuntime.create({
    plugins: [{
      id: "prepare-thread", setup(beavory) {
        beavory.hook(threadHooks.prepare, (event, context) => {
          expect(context.session?.id).toBe("session");
          if (failPreparation) throw Error("could not prepare Thread");
          return event.payload;
        });
        beavory.hook(sessionHooks.created, (_event, context) => {
          created.push(context.session.thread.getId());
        });
      }
    }]
  });
  try {
    const options = { id: "session", threadId: "first" };
    await expect(h.controller.createSession(options)).rejects.toThrow("could not prepare Thread");
    expect(await h.backend.sessions.get(options.id)).toBeNull();
    expect(created).toEqual([]);
    failPreparation = false;
    const session = await h.controller.createSession(options);
    expect(session.thread.getId()).toBe(options.threadId);
    expect(await h.backend.sessions.get(options.id)).toMatchObject({ revision: 1, selectedThreadId: options.threadId });
    expect(created).toEqual([options.threadId]);
  } finally { await h.dispose(); }
});

it("removes the initial Thread when the Session write loses its compare-and-set", async () => {
  const h = await MockRuntime.create();
  try {
    const write = h.backend.sessions.compareAndSet.bind(h.backend.sessions);
    const conflict = Object.assign(Error("lost"), { code: "CommitConflict" });
    h.backend.sessions.compareAndSet = () => Promise.reject(conflict);
    const options = { id: "session", threadId: "first" };
    await expect(h.controller.createSession(options)).rejects.toBe(conflict);
    expect(await h.backend.threads.get(options.threadId, { includeDeleted: true })).toBeNull();
    h.backend.sessions.compareAndSet = write;
    expect((await h.controller.createSession(options)).thread.getId()).toBe(options.threadId);
  } finally { await h.dispose(); }
});

it("persists independent Sessions and restores a selection with stale-writer protection", async () => {
  const h = await MockRuntime.create();
  try {
    const a = await h.controller.createSession({
      scope: { user: "one" },
      metadata: { label: "work" },
    });
    const b = await h.controller.createSession({ scope: { user: "one" } });
    expect(a.id).not.toBe(b.id);
    const first = await a.thread.create({ title: "first" });
    const restored = (await h.controller.getSession(a.id, {
      scope: { user: "one" },
    }))!;
    expect(restored.thread.getId()).toBe(first.id);
    expect(restored.metadata()).toEqual({ label: "work" });
    expect(
      await h.controller.getSession(a.id, { scope: { user: "other" } }),
    ).toBeNull();
    const other = await createThread(h.controller, { scope: { user: "one" } });
    await a.thread.switch(other.id);
    await expect(restored.thread.switch(first.id)).rejects.toMatchObject({
      code: "CommitConflict",
    });
    expect(restored.thread.getId()).toBe(first.id);
    await a.thread.delete();
    expect((await h.controller.getSession(a.id))!.thread.getId()).toBeNull();
    await a.dispose();
    expect(await h.controller.getSession(a.id)).not.toBeNull();
    expect(
      (await h.controller.listSessions({ scope: { user: "one" } })).items,
    ).toHaveLength(2);
  } finally {
    await h.dispose();
  }
});

it("leaves selection unchanged and emits no success when persistence fails", async () => {
  const h = await MockRuntime.create();
  try {
    const session = await h.controller.createSession();
    const first = await session.thread.create();
    const events: string[] = [];
    session.subscribe((event) => events.push(event.type));
    h.backend.sessions.compareAndSet = async () => {
      throw Error("disk unavailable");
    };
    expect(
      await session.thread.create().then(
        () => null,
        (error) => error.message,
      ),
    ).toBe("disk unavailable");
    expect(session.thread.getId()).toBe(first.id);
    expect(events).not.toContain("session.thread-created");
    expect((await listThreads(h.controller)).items).toHaveLength(2);
  } finally {
    await h.dispose();
  }
});

it("does not let stale deletion adopt another handle revision while retaining the old selection", async () => {
  const h = await MockRuntime.create();
  try {
    const a = await h.controller.createSession();
    const old = await a.thread.create();
    const b = (await h.controller.getSession(a.id))!;
    await b.thread.create();
    const unrelated = await createThread(h.controller);
    expect(
      await a.thread.delete({ threadId: unrelated.id }).then(
        () => null,
        (e) => e.code,
      ),
    ).toBe("CommitConflict");
    expect(await getThread(h.controller, unrelated.id).then((t) => t?.id)).toBe(
      unrelated.id,
    );
    expect(a.thread.getId()).toBe(old.id);
    expect(
      await a
        .followUp({
          schemaVersion: 1,
          id: "input",
          role: "user",
          content: [{ type: "text", text: "stale" }],
          metadata: {},
        })
        .then(
          () => null,
          (e) => e.code,
        ),
    ).toBe("CommitConflict");
  } finally {
    await h.dispose();
  }
});

it("does not absorb a concurrent selection write that occurs during deletion", async () => {
  const h = await MockRuntime.create();
  try {
    const a = await h.controller.createSession();
    const old = await a.thread.create();
    const b = (await h.controller.getSession(a.id))!;
    await h.controller.plugins.attach({
      id: "concurrent-selection",
      setup(beavory) {
        beavory.hook("thread.before-delete", async () => {
          await b.thread.create();
        });
      },
    });
    expect(
      await a.thread.delete().then(
        () => null,
        (e) => e.code,
      ),
    ).toBe("CommitConflict");
    expect(a.thread.getId()).toBe(old.id);
    expect((await h.controller.getSession(a.id))!.thread.getId()).toBe(
      b.thread.getId(),
    );
  } finally {
    await h.dispose();
  }
});
