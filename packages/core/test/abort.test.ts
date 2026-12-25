import { randomUUID } from "node:crypto";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, Controller, createTool, BeavoryError, type Plugin } from "../src/index.js";
import { MockModel, type MockModelScript } from "../src/testing/mock-model.js";
import { createMemoryBackend } from "../src/state/memory-backend.js";

/** Cancels in one place each; the `abort-sweep` tests cover every point where an execution waits. */
const ASK: MockModelScript = { toolCalls: [{ name: "ask", input: {} }] };
/** Longer than any microtask of the code under test. */
const RELEASE_MS = 10;
const ask = createTool({
  name: "ask", description: "Ask", inputSchema: z.object({}), payloadSchema: z.json(), responseSchema: z.object({ a: z.number() }),
  execute: (_input, context) => context.suspend({ q: 1 }), resume: () => "answered",
});

async function start(scripts: MockModelScript[], setup: Plugin["setup"] = () => { }) {
  const backend = createMemoryBackend(), model = new MockModel(scripts), agent = new Agent({ id: randomUUID(), model, tools: { ask } });
  // Still readable after the Controller is disposed.
  backend.close = async () => { };
  const controller = new Controller({ id: randomUUID(), agent, plugins: [{ id: "kept", setup(beavory) { beavory.storage.register(backend); } }, { id: "test", setup }] });
  await controller.initialize();
  const stored = async (threadId: string, streamId: string) => {
    const stream = await backend.executions.get("streams", streamId, { threadId });
    return `${stream?.status}:${stream?.reason}`;
  };
  const calls = vi.spyOn(model, "stream");
  return { agent, backend, controller, calls, stored };
}
type Session = Awaited<ReturnType<Controller["createSession"]>>;
const becomes = (session: Session, status: string) => vi.waitFor(() => expect(session.state.get().status).toBe(status));
/** A Session whose execution on a new Thread waits for an answer. */
async function waiting(controller: Controller) {
  const session = await controller.createSession(), { id: threadId } = await session.thread.create(), { streamId } = await session.followUp("question");
  await becomes(session, "suspended");
  return { session, threadId, streamId };
}
const answer = (session: Session, options: { signal?: AbortSignal; limits?: { maxTurns: number } } = {}) => session.resume({ interrupt: session.state.get().interrupt!, value: { a: 1 }, ...options });
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Never waits longer for what a deadlock would hold for good. */
const ends = (work: Promise<unknown> | undefined) => Promise.race([Promise.resolve(work).then(() => "ended"), pause(1000).then(() => "hangs")]);
/** Calls `act` once, while the commit that stores this status is on its way; the commit waits for what it returns. */
function whileStoring(backend: ReturnType<typeof createMemoryBackend>, status: string, act: () => void | Promise<void>) {
  const commit = backend.commits.commit.bind(backend.commits);
  let done = false;
  backend.commits.commit = (batch, lease) => {
    if (!done && batch.records.some(({ kind, data }) => kind === "streams" && (data as { status?: string }).status === status)) {
      done = true;
      const ready = act();
      if (ready) return ready.then(() => commit(batch, lease));
    }
    return commit(batch, lease);
  };
}
function slowRelease(backend: ReturnType<typeof createMemoryBackend>) {
  const release = backend.ownership.release.bind(backend.ownership);
  backend.ownership.release = async (lease) => {
    await pause(RELEASE_MS);
    return release(lease);
  };
}

describe("session.abort()", () => {
  it("ends the Thread it was asked for when the Session switches meanwhile", async () => {
    const { backend, controller, stored } = await start([ASK]);
    slowRelease(backend);
    try {
      const session = await controller.createSession(), other = await session.thread.create(), thread = await session.thread.create();
      let work: Promise<unknown> | undefined;
      session.subscribe((event) => {
        if (event.type === "stream.suspended") work ??= Promise.all([session.abort({ reason: "stop" }), session.thread.switch(other.id).catch(() => { })]);
      });
      const { streamId } = await session.followUp("question");
      await vi.waitFor(() => expect(work).toBeDefined());
      await work;
      expect(await stored(thread.id, streamId)).toBe("cancelled:stop");
    } finally {
      await controller.dispose();
    }
  });

  it("ends the Thread it was asked for when the Session switches as that execution suspends", async () => {
    const { backend, controller, stored } = await start([ASK]);
    try {
      const session = await controller.createSession(), other = await session.thread.create(), thread = await session.thread.create();
      let aborting: Promise<void> | undefined, switching: Promise<unknown> | undefined;
      whileStoring(backend, "suspended", () => { aborting = session.abort({ reason: "stop" }); });
      session.subscribe((event) => { if (event.type === "stream.suspended") switching ??= session.thread.switch(other.id).catch((error) => error); });
      const { streamId } = await session.followUp("question");
      await vi.waitFor(() => expect(switching).toBeDefined());
      await Promise.all([aborting, switching]);
      expect(await stored(thread.id, streamId)).toBe("cancelled:stop");
    } finally {
      await controller.dispose();
    }
  });

  it("drops the queue when the end of the execution is already being stored", async () => {
    const { backend, controller, calls } = await start([{ text: "one" }, { text: "two" }]);
    try {
      const session = await controller.createSession();
      await session.thread.create();
      let aborting: Promise<void> | undefined;
      whileStoring(backend, "completed", () => { aborting = session.abort(); });
      await session.followUp("one");
      await session.followUp("two");
      await vi.waitFor(() => expect(aborting).toBeDefined());
      await aborting;
      await vi.waitFor(() => expect(session.isIdle()).toBe(true));
      expect(session.followUp.count()).toBe(0);
      expect(calls).toHaveBeenCalledTimes(1);
    } finally {
      await controller.dispose();
    }
  });

  it("drops the queue when the execution completes before the abort reaches it", async () => {
    const { controller, calls } = await start([{ text: "one" }, { text: "two" }]);
    try {
      const session = await controller.createSession(), discarded: unknown[] = [];
      await session.thread.create();
      let aborting: Promise<void> | undefined;
      session.subscribe((event) => {
        if (event.type === "stream.end") aborting ??= session.abort();
        if (event.type === "session.input.discarded") discarded.push((event.payload as { cause: unknown }).cause);
      });
      await session.followUp("one");
      await session.followUp("two");
      await vi.waitFor(() => expect(aborting).toBeDefined());
      await aborting;
      await vi.waitFor(() => expect(session.isIdle()).toBe(true));
      expect(discarded).toEqual(["cancelled"]);
      expect(calls).toHaveBeenCalledTimes(1);
    } finally {
      await controller.dispose();
    }
  });

  it("drops its queue and shows the end when another Session cancelled the waiting execution", async () => {
    const { controller, calls } = await start([ASK, { text: "unused" }]);
    try {
      const { session, threadId } = await waiting(controller), other = await controller.createSession();
      await session.followUp("queued");
      await other.thread.switch(threadId);
      await other.abort({ reason: "other" });
      await session.abort({ reason: "late" });
      expect(session.followUp.count()).toBe(0);
      expect(session.state.get()).toMatchObject({ interrupt: null });
      expect(session.state.get().status).not.toBe("suspended");
      expect(calls).toHaveBeenCalledTimes(1);
    } finally {
      await controller.dispose();
    }
  });

  it("keeps showing how the waiting execution it cancels ended", async () => {
    const { controller } = await start([ASK]);
    try {
      const { session, streamId } = await waiting(controller);
      await session.abort({ reason: "stop" });
      expect(session.state.get()).toMatchObject({ status: "cancelled", streamId, reason: "stop", interrupt: null });
    } finally {
      await controller.dispose();
    }
  });

  it("runs input sent from the end of the waiting execution it cancels", async () => {
    const { backend, controller } = await start([ASK, { text: "next" }]);
    try {
      const { session } = await waiting(controller);
      slowRelease(backend);
      let sent: Promise<unknown> | undefined;
      session.subscribe((event) => { if (event.type === "stream.end") sent ??= session.followUp("next"); });
      await session.abort();
      await sent;
      await becomes(session, "completed");
    } finally {
      await controller.dispose();
    }
  });

  it("ends an execution that another Session runs, and resolves once that is stored", async () => {
    // Only the abort ends the model call.
    const { controller, calls, stored } = await start([ASK, { text: "unused", gate: new Promise(() => { }) }]);
    try {
      const { session, threadId, streamId } = await waiting(controller), other = await controller.createSession();
      await other.thread.switch(threadId);
      await answer(session);
      await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
      await other.abort({ reason: "stop" });
      expect(await stored(threadId, streamId)).toBe("cancelled:stop");
    } finally {
      await controller.dispose();
    }
  });

  it("ends another handle's execution that suspends while the abort waits for it", async () => {
    const { agent, backend, controller, stored } = await start([ASK]);
    const session = await controller.createSession(), streamId = randomUUID(), stream = agent.stream("question", { id: streamId });
    let aborting: Promise<void> | undefined;
    whileStoring(backend, "suspended", async () => {
      await session.thread.switch(stream.threadId);
      aborting = session.abort({ reason: "stop" });
    });
    for await (const _event of stream);
    expect(await ends(aborting)).toBe("ended");
    expect(await stored(stream.threadId, streamId)).toBe("cancelled:stop");
    expect(await ends(controller.dispose())).toBe("ended");
  });

  it("ends the Thread it was asked for when input for another one starts before the abort reaches it", async () => {
    const { backend, controller, stored } = await start([ASK, { text: "answer" }]);
    try {
      const session = await controller.createSession(), other = await session.thread.create(), thread = await session.thread.create();
      slowRelease(backend);
      let aborting: Promise<void> | undefined, next: Promise<{ streamId: string }> | undefined;
      whileStoring(backend, "suspended", () => { aborting = session.abort({ reason: "stop" }); });
      session.subscribe((event) => {
        if (event.type === "stream.suspended") next ??= session.thread.switch(other.id).then(() => session.followUp("other"));
      });
      const { streamId } = await session.followUp("question");
      await vi.waitFor(() => expect(next).toBeDefined());
      await aborting;
      expect(await stored(thread.id, streamId)).toBe("cancelled:stop");
      await becomes(session, "completed");
      expect(await stored(other.id, (await next!).streamId)).toBe("completed:null");
    } finally {
      await controller.dispose();
    }
  });

  it("ends the Thread of a recover that was refused, also when the Session switched while it closed", async () => {
    let refused: (() => Promise<void>) | undefined;
    const { backend, controller, stored } = await start([{ text: "unused" }], (beavory) => {
      beavory.hook("model.recover", async () => { await refused?.(); });
    });
    try {
      const session = await controller.createSession(), other = await session.thread.create(), thread = await session.thread.create(), { commit } = backend.commits;
      backend.commits.commit = async (batch, lease) => {
        const receipt = await commit(batch, lease);
        if (batch.records.some(({ kind }) => kind === "model_attempts")) backend.commits.commit = async () => { throw new Error("storage down"); };
        return receipt;
      };
      const { streamId } = await session.followUp("question");
      await vi.waitFor(() => expect(session.isIdle()).toBe(true));
      expect(await stored(thread.id, streamId)).toBe("running:null");
      backend.commits.commit = commit;
      // Its disposer keeps the refused call from closing.
      await controller.plugins.attach({ id: "slow", setup: (beavory) => { beavory.defer(async () => { await pause(60); }); } });
      refused = async () => {
        await session.abort({ reason: "stop" });
        void controller.plugins.detach("slow");
      };
      await expect(session.recover({ streamId })).rejects.toThrow();
      await session.thread.switch(other.id);
      await vi.waitFor(async () => expect(await stored(thread.id, streamId)).toBe("cancelled:stop"));
    } finally {
      await controller.dispose();
    }
  });

  it.each(["agent", "session"] as const)("rejects when the end is not stored, whatever error the storage gives (%s)", async (kind) => {
    for (const code of ["OwnershipLost", "CommitConflict", "StorageUnavailable"] as const) {
      const { agent, backend, controller, calls, stored } = await start([{ text: "unused", gate: new Promise(() => { }) }]);
      try {
        const session = await controller.createSession(), { id: threadId } = await session.thread.create(), direct = randomUUID();
        const stream = kind === "agent" ? agent.stream("question", { id: direct }) : undefined;
        const { streamId } = stream ? { streamId: direct } : await session.followUp("question");
        await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(1));
        backend.commits.commit = async () => { throw new BeavoryError(code, "not stored"); };
        await expect(stream ? agent.abort(streamId) : session.abort()).rejects.toMatchObject({ code });
        expect(await stored(stream?.threadId ?? threadId, streamId)).toBe("running:null");
      } finally {
        await controller.dispose();
      }
    }
  });

  it("reports an end that is not stored after a hook asked for it", async () => {
    let abort: (() => Promise<void>) | undefined;
    const { backend, controller } = await start([{ text: "unused" }], (beavory) => { beavory.hook("turn.start", () => abort?.()); });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const session = await controller.createSession();
      await session.thread.create();
      abort = async () => {
        await session.abort();
        backend.commits.commit = async () => { throw new Error("storage down"); };
      };
      await session.followUp("question");
      await vi.waitFor(() => expect(session.isIdle()).toBe(true));
      await pause(RELEASE_MS);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      await controller.dispose();
    }
  });

  it("shows the selected Thread when the Session switches during the abort", async () => {
    const { backend, controller } = await start([{ text: "answer" }, ASK]);
    try {
      const session = await controller.createSession(), other = await session.thread.create();
      await session.followUp("question");
      await becomes(session, "completed");
      await session.thread.create();
      await session.followUp("question");
      await becomes(session, "suspended");
      const commit = backend.commits.commit.bind(backend.commits);
      backend.commits.commit = async (batch, lease) => { await pause(8); return commit(batch, lease); };
      await Promise.all([session.abort({ reason: "stop" }), session.thread.switch(other.id)]);
      expect(session.state.get()).toMatchObject({ threadId: other.id, status: "idle", messages: [{ role: "user" }, { role: "assistant" }] });
    } finally {
      await controller.dispose();
    }
  });

  it("hydrates only the selected Thread when the Session switches while the abort reads the other one", async () => {
    const { backend, controller } = await start([ASK, { text: "next" }]);
    try {
      const { session, threadId } = await waiting(controller), other = await controller.createSession();
      const target = await session.thread.create();
      await session.thread.switch(threadId);
      await other.thread.switch(threadId);
      await other.abort();
      const get = backend.checkpoints.get.bind(backend.checkpoints);
      let aborting: Promise<void> | undefined, slow = true;
      backend.checkpoints.get = async (id) => {
        const found = await get(id);
        if (slow && found?.threadId === threadId) { slow = false; await pause(20); }
        return found;
      };
      aborting = session.abort();
      await pause(5);
      await session.thread.switch(target.id);
      await aborting;
      expect(session.state.get()).toMatchObject({ threadId: target.id, messages: [] });
    } finally {
      await controller.dispose();
    }
  });

  it.each(["while it reads", "as its read is answered"] as const)("runs all input sent while it looks at an execution that another Session ended (%s)", async (when) => {
    const read = Promise.withResolvers<void>(), reading = Promise.withResolvers<void>(), sent = Promise.withResolvers<void>();
    const { backend, controller } = await start([ASK, { text: "one", gate: sent.promise }, { text: "two" }]);
    try {
      const { session, threadId } = await waiting(controller), other = await controller.createSession(), answered: string[] = [];
      await session.followUp("dropped");
      await other.thread.switch(threadId);
      await other.abort({ reason: "other" });
      const get = backend.threads.get.bind(backend.threads), restore = session.restoreState.bind(session);
      let slow = false;
      session.restoreState = () => { slow = true; return restore(); };
      backend.threads.get = async (...args) => {
        const wait = slow;
        slow = false;
        if (wait) {
          reading.resolve();
          await read.promise;
        }
        return get(...args);
      };
      const changed = vi.fn();
      session.subscribe("state.changed", ({ payload }) => { changed(payload.state.status); });
      session.subscribe((event) => { if (event.type === "stream.end") answered.push(event.payload.status); });
      const aborting = session.abort();
      await reading.promise;
      if (when === "as its read is answered") read.resolve();
      await session.followUp("one");
      await session.followUp("two");
      if (when === "while it reads") expect(session.followUp.count()).toBe(2);
      read.resolve();
      await aborting;
      sent.resolve();
      await vi.waitFor(() => expect(answered).toEqual(["completed", "completed"]));
      expect(session.isIdle()).toBe(true);
      expect(session.state.get().messages.filter(({ role }) => role === "user")).toHaveLength(3);
      expect(changed.mock.calls.flat()).toContain("idle");
    } finally {
      read.resolve();
      sent.resolve();
      await controller.dispose();
    }
  });

  it("runs input sent during an abort that fails, when nothing waits on the Thread any more", async () => {
    const { backend, controller } = await start([ASK, { text: "next" }]);
    try {
      const { session, threadId } = await waiting(controller), other = await controller.createSession();
      await other.thread.switch(threadId);
      await other.abort();
      const get = backend.threads.get.bind(backend.threads);
      backend.threads.get = async () => {
        backend.threads.get = get;
        await pause(20);
        throw new Error("storage down");
      };
      const failing = expect(session.abort()).rejects.toThrow("storage down");
      await session.followUp("next");
      await failing;
      await becomes(session, "completed");
    } finally {
      await controller.dispose();
    }
  });

  it("unblocks its input when the Thread cannot be read after the end", async () => {
    const { controller } = await start([ASK, { text: "next" }]);
    try {
      const { session, threadId } = await waiting(controller), other = await controller.createSession();
      await other.thread.switch(threadId);
      await other.abort();
      session.restoreState = async () => { throw new Error("storage down"); };
      const aborting = session.abort();
      await session.followUp("next");
      await aborting;
      await becomes(session, "completed");
    } finally {
      await controller.dispose();
    }
  });

  it("runs input sent after it once the execution that another Session runs has ended", async () => {
    let inHook: (() => void) | undefined;
    const { controller, stored } = await start([ASK, { text: "first" }, { text: "next" }], (beavory) => {
      beavory.hook("model.end", async () => {
        if (!inHook) return;
        inHook();
        inHook = undefined;
        await pause(60);
      });
    });
    try {
      const { session, threadId, streamId } = await waiting(controller), other = await controller.createSession();
      await other.thread.switch(threadId);
      await other.followUp("dropped");
      const entered = new Promise<void>((resolve) => { inHook = resolve; });
      await answer(session);
      await entered;
      await other.abort({ reason: "stop" });
      expect(await stored(threadId, streamId)).toBe("running:null");
      const next = await other.followUp("next");
      await becomes(other, "completed");
      expect(await stored(threadId, streamId)).toBe("cancelled:stop");
      expect(await stored(threadId, next.streamId)).toBe("completed:null");
      expect(other.followUp.count()).toBe(0);
    } finally {
      await controller.dispose();
    }
  });

  it("runs input sent after an abort that joined another Session's cancel in one of its hooks", async () => {
    let inHook: (() => Promise<void>) | undefined;
    const { controller } = await start([ASK, { text: "next" }], (beavory) => { beavory.hook("stream.cancel", () => inHook?.()); });
    try {
      const { session, threadId } = await waiting(controller), other = await controller.createSession();
      await other.thread.switch(threadId);
      await other.followUp("dropped");
      inHook = async () => {
        await other.abort();
        await other.followUp("next");
      };
      await session.abort();
      await becomes(other, "completed");
      expect(other.followUp.count()).toBe(0);
      expect(other.state.get().messages.filter(({ role }) => role === "user")).toHaveLength(2);
    } finally {
      await controller.dispose();
    }
  });

  it.each(["running", "suspending"] as const)("runs input sent after an abort that a hook's execution delays (%s)", async (phase) => {
    let entered: (() => void) | undefined;
    const { controller, stored } = await start([phase === "running" ? { text: "first" } : ASK, { text: "next" }], (beavory) => {
      beavory.hook(phase === "running" ? "model.end" : "stream.suspended", async () => {
        entered?.();
        entered = undefined;
        await pause(30);
      });
    });
    try {
      const session = await controller.createSession(), { id: threadId } = await session.thread.create();
      const hook = new Promise<void>((resolve) => { entered = resolve; });
      const first = await session.followUp("question");
      await hook;
      await session.followUp("dropped");
      await session.abort({ reason: "stop" });
      const next = await session.followUp("next");
      await vi.waitFor(async () => expect(await stored(threadId, next.streamId)).toBe("completed:null"));
      expect(await stored(threadId, first.streamId)).toBe("cancelled:stop");
      expect(session.followUp.count()).toBe(0);
    } finally {
      await controller.dispose();
    }
  });

  it("does not end the next input's execution when a hook asks twice and storage answers the second one late", async () => {
    let ask: (() => Promise<void>) | undefined;
    const { backend, controller, stored } = await start([ASK, { text: "next", gate: pause(100) }], (beavory) => { beavory.hook("stream.suspended", () => ask?.()); });
    try {
      const session = await controller.createSession(), { id: threadId } = await session.thread.create();
      let next: { streamId: string } | undefined;
      ask = async () => {
        ask = undefined;
        await Promise.all([session.abort({ reason: "stop" }), session.abort({ reason: "again" })]);
        next = await session.followUp("next");
        const get = backend.threads.get.bind(backend.threads);
        let reads = 0;
        backend.threads.get = async (...args) => {
          if (++reads === 2) await pause(50);
          return get(...args);
        };
      };
      const first = await session.followUp("question");
      await vi.waitFor(async () => expect(await stored(threadId, next!.streamId)).toBe("completed:null"));
      expect(await stored(threadId, first.streamId)).toBe("cancelled:stop");
    } finally {
      await controller.dispose();
    }
  });

  it("drops input sent while an abort looks for the execution, although a hook lets it resolve early", async () => {
    let entered: (() => void) | undefined;
    const { backend, controller } = await start([ASK, { text: "first" }, { text: "next" }], (beavory) => {
      beavory.hook("model.end", async () => {
        entered?.();
        if (entered) await pause(60);
        entered = undefined;
      });
    });
    try {
      const { session, threadId } = await waiting(controller), other = await controller.createSession(), discarded = vi.fn();
      await other.thread.switch(threadId);
      const hook = new Promise<void>((resolve) => { entered = resolve; });
      await answer(session);
      await hook;
      const get = backend.threads.get.bind(backend.threads);
      let slow = true;
      backend.threads.get = async (...args) => {
        const wait = slow;
        slow = false;
        if (wait) await pause(20);
        return get(...args);
      };
      other.subscribe("session.input.discarded", discarded);
      const aborting = other.abort();
      await other.followUp("dropped");
      await aborting;
      await other.followUp("next");
      await becomes(other, "completed");
      expect(discarded).toHaveBeenCalledTimes(1);
    } finally {
      await controller.dispose();
    }
  });

  it("drops what was sent before it when a hook of the Session's own cancel asks again", async () => {
    let ask: (() => Promise<void>) | undefined;
    const { controller } = await start([ASK, { text: "next" }], (beavory) => {
      beavory.hook("state.changed", async ({ payload }) => { if (payload.state.status === "cancelled") await ask?.(); });
    });
    try {
      const { session } = await waiting(controller), discarded = vi.fn();
      session.subscribe("session.input.discarded", discarded);
      ask = async () => {
        ask = undefined;
        await session.followUp("dropped");
        await session.abort();
        await session.followUp("next");
      };
      await session.abort();
      await becomes(session, "completed");
      expect(discarded).toHaveBeenCalledTimes(1);
      expect(session.state.get().messages.filter(({ role }) => role === "user")).toHaveLength(2);
    } finally {
      await controller.dispose();
    }
  });

  it.each(["same", "another"] as const)("does not end the next input's execution when the second abort finds it late (%s Session)", async (by) => {
    const [storing, store, reading, read, answer] = Array.from({ length: 5 }, () => Promise.withResolvers<void>());
    const { backend, calls, controller, stored } = await start([ASK, { text: "next", gate: answer!.promise }]);
    try {
      const { session, threadId, streamId } = await waiting(controller), other = await controller.createSession();
      await other.thread.switch(threadId);
      const get = backend.threads.get.bind(backend.threads);
      let late = false;
      backend.threads.get = async (...args) => {
        const wait = late;
        late = false;
        if (wait) {
          reading!.resolve();
          await read!.promise;
        }
        return get(...args);
      };
      whileStoring(backend, "cancelled", () => {
        storing!.resolve();
        return store!.promise;
      });
      const first = session.abort({ reason: "first" });
      await storing!.promise;
      late = true;
      const second = (by === "same" ? session : other).abort({ reason: "second" });
      await reading!.promise;
      store!.resolve();
      await first;
      const next = await session.followUp("next");
      await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
      read!.resolve();
      // Asks for the end of the next execution, if it is wrong, before that one can complete.
      await nextMacrotask();
      answer!.resolve();
      await second;
      await becomes(session, "completed");
      expect([await stored(threadId, streamId), await stored(threadId, next.streamId)]).toEqual(["cancelled:first", "completed:null"]);
    } finally {
      for (const gate of [store, read, answer]) gate!.resolve();
      await controller.dispose();
    }
  });

  it.each([
    ["cancelled, in a hook", ASK, "hook", "late"], ["cancelled, before the release", ASK, "release", "late"],
    ["cancelled, in a hook, selected before it began", ASK, "hook", "early"], ["completed, in a hook, selected before it began", { text: "first" }, "hook", "early"],
    ["cancelled, before the release, selected before it began", ASK, "release", "early"],
  ] as const)("runs input for a Thread whose execution another Session ended but still holds (%s)", async (_name, script, where, selects) => {
    const open = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
    let holds = false;
    const hold = async () => {
      if (!holds) return;
      holds = false;
      held.resolve();
      await open.promise;
    };
    const { backend, controller, stored } = await start([script, { text: "next" }], (beavory) => { beavory.hook("stream.end", () => where === "hook" ? hold() : undefined); });
    const release = backend.ownership.release.bind(backend.ownership);
    backend.ownership.release = async (lease) => {
      if (where === "release") await hold();
      return release(lease);
    };
    try {
      const session = await controller.createSession(), { id: threadId } = await session.thread.create(), other = await controller.createSession();
      const errors = vi.fn();
      other.subscribe("stream.error", ({ payload }) => { errors(payload.error.code); });
      if (selects === "early") await other.thread.switch(threadId);
      if (script === ASK) {
        await session.followUp("question");
        await becomes(session, "suspended");
      }
      if (selects === "late") await other.thread.switch(threadId);
      holds = true;
      const ending = script === ASK ? session.abort() : session.followUp("question");
      await held.promise;
      const next = await other.followUp("next");
      // The memory backend needs no timers: input that does not wait has been refused by now.
      await nextMacrotask();
      expect([errors.mock.calls, other.isIdle()]).toEqual([[], false]);
      open.resolve();
      await ending;
      await becomes(other, "completed");
      expect(await stored(threadId, next.streamId)).toBe("completed:null");
    } finally {
      open.resolve();
      await controller.dispose();
    }
  });

  /** `session` waits for an answer, and `other` selected its Thread meanwhile. */
  async function watched(scripts: MockModelScript[], setup?: Plugin["setup"]) {
    const started = await start([ASK, ...scripts], setup), { session, threadId, streamId } = await waiting(started.controller), other = await started.controller.createSession();
    await other.thread.switch(threadId);
    return { ...started, session, other, threadId, streamId };
  }

  it("runs input for a Thread that another Session's cancel held when the next read of that Thread fails", async () => {
    const open = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
    const { backend, controller, session, other, threadId, stored } = await watched([{ text: "next" }], (beavory) => {
      beavory.hook("stream.end", ({ payload }) => {
        if (payload.status !== "cancelled") return;
        held.resolve();
        return open.promise;
      });
    });
    try {
      const ending = session.abort();
      await held.promise;
      const next = await other.followUp("next"), get = backend.threads.get.bind(backend.threads);
      let fails = true;
      backend.threads.get = async (...args) => {
        const failing = fails;
        fails = false;
        if (failing) throw new BeavoryError("StorageUnavailable", "once");
        return get(...args);
      };
      open.resolve();
      await ending;
      await becomes(other, "completed");
      expect([fails, await stored(threadId, next.streamId)]).toEqual([false, "completed:null"]);
    } finally {
      open.resolve();
      await controller.dispose();
    }
  });

  it.each(["before the cancel", "while the cancel is stored"] as const)("runs input that another Session sent %s", async (when) => {
    const { backend, controller, session, other, threadId, stored } = await watched([{ text: "next" }]);
    try {
      const send = () => other.followUp("next");
      let sent = when === "before the cancel" ? await send() : undefined;
      if (!sent) whileStoring(backend, "cancelled", async () => { sent = await send(); });
      await session.abort();
      await becomes(other, "completed");
      expect(await stored(threadId, sent!.streamId)).toBe("completed:null");
    } finally {
      await controller.dispose();
    }
  });

  it.each(["other", "session"] as const)("runs input that waits behind an answer another Session completed (sent by %s)", async (by) => {
    const { controller, session, other, threadId, stored } = await watched([{ text: "answered" }, { text: "next" }]);
    try {
      const [sender, answers] = by === "other" ? [other, session] : [session, other], next = await sender.followUp("next");
      await answer(answers);
      await becomes(answers, "completed");
      await becomes(sender, "completed");
      expect(await stored(threadId, next.streamId)).toBe("completed:null");
    } finally {
      await controller.dispose();
    }
  });

  it("runs input whose look at the Thread is answered only after the execution there has ended", async () => {
    const { backend, controller, session, other, threadId, stored } = await watched([{ text: "answered" }, { text: "next" }]);
    const reading = Promise.withResolvers<void>(), read = Promise.withResolvers<void>(), get = backend.threads.get.bind(backend.threads);
    try {
      let late = true;
      backend.threads.get = async (...args) => {
        const wait = late, found = await get(...args);
        late = false;
        if (wait) {
          reading.resolve();
          await read.promise;
        }
        return found;
      };
      const sending = other.followUp("next");
      await reading.promise;
      await answer(session);
      await becomes(session, "completed");
      await nextMacrotask();
      read.resolve();
      const next = await sending;
      await becomes(other, "completed");
      expect(await stored(threadId, next.streamId)).toBe("completed:null");
    } finally {
      read.resolve();
      await controller.dispose();
    }
  });

  it("runs input sent while another Session's cancel of the own answer runs its hooks", async () => {
    const open = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
    const { controller, session, other, threadId, stored } = await watched([{ text: "next" }], (beavory) => {
      beavory.hook("stream.end", ({ payload }) => {
        if (payload.status !== "cancelled") return;
        held.resolve();
        return open.promise;
      });
    });
    try {
      const ending = other.abort();
      await held.promise;
      const next = await session.followUp("next");
      open.resolve();
      await ending;
      await becomes(session, "completed");
      expect(await stored(threadId, next.streamId)).toBe("completed:null");
    } finally {
      open.resolve();
      await controller.dispose();
    }
  });

  const ENDINGS = {
    "completed": { script: { text: "answered" }, queue: "ran" },
    "failed": { script: { error: new Error("down") }, queue: "failed" },
    "stopped": { script: { text: "unused" }, queue: "stopped" },
    "suspended": { script: ASK, queue: "waits" },
    "interrupted": { script: { text: "unused" }, queue: "waits" },
    "cancelled by its own signal": { script: { text: "unused", gate: new Promise<void>(() => { }) }, queue: "ran" },
    "cancelled by an abort": { script: { text: "unused", gate: new Promise<void>(() => { }) }, queue: "cancelled" },
  } as const;
  it.each((Object.keys(ENDINGS) as (keyof typeof ENDINGS)[]).flatMap((ending) => (["session", "other"] as const).map((by) => ({ ending, by }))))("treats what waits behind an answer alike whichever Session continues it ($ending, by $by)", async ({ ending, by }) => {
    const { script, queue } = ENDINGS[ending], { backend, controller, calls, session, other, threadId, stored } = await watched([script, { text: "next" }]);
    try {
      const causes: string[] = [], control = new AbortController(), answers = by === "session" ? session : other;
      session.subscribe("session.input.discarded", ({ payload }) => { causes.push(payload.cause); });
      const next = await session.followUp("next"), ended = Promise.withResolvers<string>();
      answers.subscribe((event) => { if (event.type === "stream.end" || event.type === "stream.suspended") ended.resolve(event.payload.status); });
      if (ending === "interrupted") {
        const commit = backend.commits.commit.bind(backend.commits);
        let fails = true;
        backend.commits.commit = async (batch, lease) => {
          const failing = fails && batch.records.some(({ kind, data }) => kind === "tool_executions" && !!(data as { result?: unknown }).result);
          if (!failing) return commit(batch, lease);
          fails = false;
          throw new BeavoryError("StorageUnavailable", "once");
        };
      }
      await answer(answers, { signal: control.signal, ...(ending === "stopped" ? { limits: { maxTurns: 1 } } : {}) });
      if (ending.startsWith("cancelled")) await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
      if (ending === "cancelled by its own signal") control.abort("own");
      if (ending === "cancelled by an abort") await answers.abort({ reason: "stop" });
      expect(await ended.promise).toBe(ending.split(" ")[0]);
      if (queue === "ran") await vi.waitFor(async () => expect(await stored(threadId, next.streamId)).toBe("completed:null"));
      else if (queue === "waits") {
        await nextMacrotask();
        expect(session.followUp.count()).toBe(1);
      } else await vi.waitFor(() => expect([causes, session.followUp.count()]).toEqual([[queue], 0]));
      if (queue === "ran" || queue === "waits") expect(causes).toEqual([]);
    } finally {
      await controller.dispose();
    }
  });

  it.each(["stored", "not stored"] as const)("drops only what waited before another Session's cancel of the own answer began (%s)", async (outcome) => {
    const { backend, controller, session, other, threadId, stored, calls } = await watched([{ text: "later" }]);
    try {
      const dropped: string[] = [];
      session.subscribe("session.input.discarded", ({ payload }) => { dropped.push(payload.receipt.streamId + ":" + payload.cause); });
      const before = await session.followUp("before");
      let later: { streamId: string } | undefined;
      whileStoring(backend, "cancelled", async () => {
        later = await session.followUp("later");
        if (outcome === "not stored") throw new BeavoryError("InvalidData", "refused");
      });
      if (outcome === "not stored") {
        await expect(other.abort()).rejects.toThrow("refused");
        await nextMacrotask();
        expect([dropped, session.followUp.count()]).toEqual([[], 2]);
        // Both wait behind the question again.
        await other.abort();
        await vi.waitFor(() => expect(dropped).toEqual([before.streamId + ":cancelled", later!.streamId + ":cancelled"]));
        expect(calls).toHaveBeenCalledTimes(1);
        return;
      }
      await other.abort();
      await becomes(session, "completed");
      expect([dropped, await stored(threadId, later!.streamId)]).toEqual([[before.streamId + ":cancelled"], "completed:null"]);
      expect(session.state.get().messages.filter(({ role }) => role === "user")).toHaveLength(2);
    } finally {
      await controller.dispose();
    }
  });

  it.each(["session", "other"] as const)("runs what waits behind an answer that a recovery ends because a tool's outcome is unknown (by %s)", async (by) => {
    const { controller, session, other, threadId, streamId, stored } = await watched([{ toolCalls: [{ name: "charge", input: {} }] }, { text: "next" }], (beavory) => {
      beavory.tools.register(createTool({
        name: "charge", description: "Charge", inputSchema: z.object({}),
        execute: () => { throw new BeavoryError("StorageUnavailable", "lost answer"); },
      }));
    });
    try {
      const discarded = vi.fn(), answers = by === "session" ? session : other, interrupted = Promise.withResolvers<string>();
      session.subscribe("session.input.discarded", discarded);
      answers.subscribe((event) => { if (event.type === "stream.end") interrupted.resolve(event.payload.status); });
      const next = await session.followUp("next");
      await answer(answers);
      expect(await interrupted.promise).toBe("interrupted");
      expect(session.followUp.count()).toBe(1);
      await answers.recover({ streamId });
      await vi.waitFor(async () => expect(await stored(threadId, next.streamId)).toBe("completed:null"));
      expect([await stored(threadId, streamId), discarded.mock.calls.length]).toEqual(["cancelled:ToolOutcomeUnknown", 0]);
    } finally {
      await controller.dispose();
    }
  });

  it("drops only what waited before another Session's continuation of the own answer failed", async () => {
    const open = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
    const { controller, session, other, threadId, stored } = await watched([{ error: new Error("down") }, { text: "later" }], (beavory) => {
      beavory.hook("stream.end", ({ payload }) => {
        if (payload.status !== "failed") return;
        held.resolve();
        return open.promise;
      });
    });
    try {
      const dropped: string[] = [];
      session.subscribe("session.input.discarded", ({ payload }) => { dropped.push(payload.receipt.streamId + ":" + payload.cause); });
      const before = await session.followUp("before");
      await answer(other);
      await held.promise;
      const later = await session.followUp("later");
      open.resolve();
      await becomes(session, "completed");
      expect([dropped, await stored(threadId, later.streamId)]).toEqual([[before.streamId + ":failed"], "completed:null"]);
    } finally {
      open.resolve();
      await controller.dispose();
    }
  });

  it("leaves a disposed Session alone when the execution it waited behind ends", async () => {
    const { controller, session, other } = await watched([{ text: "answered" }, { text: "unused" }]);
    try {
      const wake = vi.spyOn(other, "wake");
      await other.followUp("dropped");
      await other.dispose();
      await answer(session);
      await becomes(session, "completed");
      await nextMacrotask();
      expect([wake.mock.calls.length, session.state.get().messages.filter(({ role }) => role === "user").length]).toEqual([0, 1]);
    } finally {
      await controller.dispose();
    }
  });

  it("shows the end of an execution that another Session ran", async () => {
    const { controller, calls } = await start([ASK, { text: "unused", gate: new Promise(() => { }) }]);
    try {
      const { session, threadId } = await waiting(controller), other = await controller.createSession();
      await other.thread.switch(threadId);
      await answer(session);
      await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
      const changed = vi.fn();
      other.subscribe("state.changed", ({ payload }) => { changed(payload.state.status); });
      await other.abort({ reason: "stop" });
      expect(other.state.get()).toMatchObject({ status: "idle", interrupt: null });
      expect(changed).toHaveBeenLastCalledWith("idle");
    } finally {
      await controller.dispose();
    }
  });
});

describe("agent.abort()", () => {
  it("leaves an execution whose cancel failed open to signals and another abort", async () => {
    const { agent, backend, controller, stored } = await start([ASK]);
    try {
      const { threadId, streamId } = await agent.generate("question"), { commit } = backend.commits;
      backend.commits.commit = async () => { throw new Error("storage down"); };
      await expect(agent.abort(streamId)).rejects.toThrow("storage down");
      backend.commits.commit = commit;
      await agent.sendSignal({ streamId, content: "note" });
      const interrupt = (await controller.queries.snapshot(threadId)).execution!.pendingInterruptId!;
      await expect(agent.generate({ resume: { interrupt: { id: interrupt, threadId }, value: { a: "wrong" } } } as never)).rejects.toThrow();
      await agent.abort(streamId, { reason: "again" });
      expect(await stored(threadId, streamId)).toBe("cancelled:again");
    } finally {
      await controller.dispose();
    }
  });

  it("tries once more when the handle's cancel of the suspending execution was not stored", async () => {
    const { agent, backend, controller, stored } = await start([ASK]);
    try {
      const streamId = randomUUID(), stream = agent.stream("question", { id: streamId }), { commit } = backend.commits;
      let aborting: Promise<void> | undefined;
      whileStoring(backend, "suspended", () => {
        aborting = agent.abort(streamId, { reason: "stop" });
        backend.commits.commit = async (batch, lease) => {
          if (!batch.records.some(({ data }) => (data as { status?: string }).status === "cancelled")) return commit(batch, lease);
          backend.commits.commit = commit;
          throw new Error("storage down");
        };
      });
      for await (const _event of stream);
      await aborting;
      expect(await stored(stream.threadId, streamId)).toBe("cancelled:stop");
    } finally {
      await controller.dispose();
    }
  });

  it("ends a retry that is not admitted yet", async () => {
    const { agent, controller, calls, stored } = await start([{ error: new Error("provider down") }, { text: "unused" }]);
    try {
      const { threadId, streamId } = await agent.generate("question");
      const retry = agent.generate({ recover: { threadId, streamId } });
      await agent.abort(streamId, { reason: "stop" });
      expect(await stored(threadId, streamId)).toBe("cancelled:stop");
      expect(await retry).toMatchObject({ status: "cancelled", reason: "stop" });
      expect(calls).toHaveBeenCalledTimes(1);
    } finally {
      await controller.dispose();
    }
  });
});

describe("a retry that is not admitted yet", () => {
  it("is not found in another scope and goes on", async () => {
    const { agent, controller } = await start([{ error: new Error("provider down") }, { text: "done" }]);
    try {
      const { threadId, streamId } = await agent.generate("question"), retry = agent.generate({ recover: { threadId, streamId } });
      await expect(agent.abort(streamId, { scope: { tenant: "other" } })).rejects.toMatchObject({ code: "ThreadNotFound" });
      expect(await retry).toMatchObject({ status: "completed" });
    } finally {
      await controller.dispose();
    }
  });
});

describe("a dispose awaited in a hook of a cancel that an earlier dispose already waits for", () => {
  const HOOKS = ["stream.cancel", "checkpoint.committed", "stream.end", "state.changed"] as const;
  it.each((["controller", "session", "agent"] as const).flatMap((kind) => HOOKS.map((name) => [kind, name] as const)))("does not hang (%s, %s)", async (kind, name) => {
    let dispose: (() => Promise<void>) | undefined, inside = false;
    const { agent, controller, stored } = await start([ASK], (beavory) => {
      beavory.hook(name, async () => {
        if (!dispose || inside) return;
        inside = true;
        await dispose();
      });
    });
    const { session, threadId, streamId } = await waiting(controller);
    dispose = () => kind === "controller" ? controller.dispose() : kind === "session" ? session.dispose() : agent.shutdown();
    const aborting = session.abort({ reason: "stop" });
    // Lets the cancel begin; none of its hooks runs yet.
    await null;
    await Promise.all([dispose(), aborting]);
    await controller.dispose();
    expect(inside).toBe(true);
    expect(await stored(threadId, streamId)).toBe("cancelled:stop");
  });
});

it("a dispose awaited in a hook of one abort does not wait for it when the Session aborts on another Thread too", async () => {
  let dispose: (() => Promise<void>) | undefined;
  const { controller, stored } = await start([ASK, ASK], (beavory) => {
    beavory.hook("stream.cancel", async () => {
      const first = dispose;
      dispose = undefined;
      if (!first) return;
      await pause(20);
      await first();
    });
  });
  const { session, threadId, streamId } = await waiting(controller), other = await session.thread.create(), second = await session.followUp("question");
  await becomes(session, "suspended");
  dispose = () => session.dispose();
  const aborting = [session.abort({ reason: "stop" })];
  await session.thread.switch(threadId);
  aborting.push(session.abort({ reason: "stop" }));
  expect(await ends(Promise.all(aborting))).toBe("ended");
  expect(await ends(controller.dispose())).toBe("ended");
  expect(await stored(threadId, streamId)).toBe("cancelled:stop");
  expect(await stored(other.id, second.streamId)).toBe("cancelled:stop");
});

it("session.dispose() waits for the Session's aborts on every Thread", async () => {
  const { backend, controller, stored } = await start([ASK, ASK]);
  try {
    const { session, threadId, streamId } = await waiting(controller), other = await session.thread.create(), second = await session.followUp("question");
    await becomes(session, "suspended");
    const commit = backend.commits.commit.bind(backend.commits);
    // The first abort takes longer than the second one.
    backend.commits.commit = async (batch, lease) => { await pause(batch.checkpoint.threadId === other.id ? 40 : 5); return commit(batch, lease); };
    const aborting = [session.abort({ reason: "stop" })];
    await session.thread.switch(threadId);
    aborting.push(session.abort({ reason: "stop" }));
    await session.dispose();
    expect([await stored(threadId, streamId), await stored(other.id, second.streamId)]).toEqual(["cancelled:stop", "cancelled:stop"]);
    await Promise.all(aborting);
  } finally {
    await controller.dispose();
  }
});
