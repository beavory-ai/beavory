import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, Controller, defineTool, type Plugin } from "../src/index.js";
import { MockModel, type MockModelScript } from "../src/testing/mock-model.js";
import { createMemoryBackend } from "../src/state/memory-backend.js";

/** Cancels in one place each; `abort-sweep.test.ts` covers every point where an execution waits. */
const ASK: MockModelScript = { toolCalls: [{ name: "ask", input: {} }] };
/** Longer than any microtask of the code under test. */
const RELEASE_MS = 10;
const ask = defineTool({
  name: "ask", description: "Ask", inputSchema: z.object({}), payloadSchema: z.json(), responseSchema: z.object({ a: z.number() }),
  execute: (_input, context) => context.suspend({ q: 1 }), resume: () => "answered",
});

async function start(scripts: MockModelScript[], setup: Plugin["setup"] = () => { }) {
  const backend = createMemoryBackend(), model = new MockModel(scripts), agent = new Agent({ id: randomUUID(), model, tools: { ask } });
  // Still readable after the Controller is disposed.
  backend.close = async () => { };
  const controller = new Controller({ id: randomUUID(), agent, plugins: [{ id: "kept", setup(tessar) { tessar.storage.register(backend); } }, { id: "test", setup }] });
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
/** Calls `act` once, while the commit that stores this status is on its way. */
function whileStoring(backend: ReturnType<typeof createMemoryBackend>, status: string, act: () => void) {
  const commit = backend.commits.commit.bind(backend.commits);
  let done = false;
  backend.commits.commit = (batch, lease) => {
    if (!done && batch.records.some(({ kind, data }) => kind === "streams" && (data as { status?: string }).status === status)) {
      done = true;
      act();
    }
    return commit(batch, lease);
  };
}
function slowRelease(backend: ReturnType<typeof createMemoryBackend>) {
  const release = backend.ownership.release.bind(backend.ownership);
  backend.ownership.release = async (lease) => {
    await new Promise((resolve) => setTimeout(resolve, RELEASE_MS));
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
      expect(session.queue.count()).toBe(0);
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
      expect(session.queue.count()).toBe(0);
      expect(session.state.get()).toMatchObject({ interrupt: null });
      expect(session.state.get().status).not.toBe("suspended");
      expect(calls).toHaveBeenCalledTimes(1);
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
      await session.resume({ interrupt: session.state.get().interrupt!, value: { a: 1 } });
      await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
      await other.abort({ reason: "stop" });
      expect(await stored(threadId, streamId)).toBe("cancelled:stop");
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
    const { agent, controller, stored } = await start([ASK], (tessar) => {
      tessar.hook(name, async () => {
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
