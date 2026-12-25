import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, Controller, defineInterruption, createTool, ToolDecision, type InterruptRecord, type Plugin } from "../src/index.js";
import { MockModel, type MockModelScript } from "../src/testing/mock-model.js";
import { createMemoryBackend } from "../src/state/memory-backend.js";
import type { StorageBackend } from "../src/state/storage-ports.js";

/** The `signal` of a call stops what runs, and nothing once the execution stores its question: for an Agent and a Session alike. */
const storage = vi.hoisted(() => ({ adopt: <T>(backend: T): T => backend }));
vi.mock("../src/state/memory-backend.js", async (original) => {
  const { createMemoryBackend } = await original<typeof import("../src/state/memory-backend.js")>();
  return { createMemoryBackend: () => storage.adopt(createMemoryBackend()) };
});

const MODES = ["Controller-bound Agent", "standalone Agent", "Session"] as const;
type Mode = (typeof MODES)[number];
type Moment = "tool" | "tool stored" | "question storing" | "question stored" | "suspended hook" | "tool.before hook";
const ASK: MockModelScript = { toolCalls: [{ name: "ask", input: {} }] };
const Approval = defineInterruption({ id: "approval", version: 1, responseSchema: z.boolean(), resolve: () => ToolDecision.allow() });

/** An AbortController whose signal counts the listeners still attached. */
function observed() {
  const control = new AbortController(), { signal } = control, live = new Set<unknown>();
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((type: string, listener: EventListener, options?: AddEventListenerOptions) => { live.add(listener); add(type, listener, options); }) as typeof signal.addEventListener;
  signal.removeEventListener = ((type: string, listener: EventListener) => { live.delete(listener); remove(type, listener); }) as typeof signal.removeEventListener;
  return { control, live };
}

/** One execution that asks a question. `at` runs when it reaches a moment. */
async function setup(mode: Mode) {
  let at: (moment: Moment) => void = () => { }, backend!: StorageBackend;
  const answering = { started: Promise.withResolvers<void>(), hold: false };
  storage.adopt = (created) => {
    backend = created as unknown as StorageBackend;
    const commit = backend.commits.commit.bind(backend.commits);
    backend.commits.commit = async (batch, ...rest) => {
      const suspending = batch.checkpoint.cause === "Suspended";
      if (suspending) at("question storing");
      const result = await commit(batch, ...rest);
      at(suspending ? "question stored" : "tool stored");
      return result;
    };
    // Read after a standalone Agent closed it.
    backend.close = async () => { };
    return created;
  };
  let asked = false;
  const ask = createTool({
    name: "ask", description: "Ask", inputSchema: z.object({}), payloadSchema: z.json(), responseSchema: z.string(),
    execute: (_input, context) => { asked = true; at("tool"); return context.suspend({}); },
    resume: async (_answer, _input, { signal }) => {
      answering.started.resolve();
      if (answering.hold) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      return "answered";
    },
  });
  const agent = new Agent({ id: randomUUID(), model: new MockModel([ASK, { text: "done" }]), tools: { ask } });
  let hookAsks = false;
  const plugin: Plugin = {
    id: "moments", setup(beavory) {
      beavory.interruptions.register(Approval);
      beavory.hook("tool.before", (_event, context) => {
        if (!hookAsks) return ToolDecision.allow();
        at("tool.before hook");
        return context.suspend(Approval);
      });
      beavory.hook("stream.suspended", () => at("suspended hook"));
    },
  };
  const controller = mode === "standalone Agent" ? undefined : new Controller({ id: randomUUID(), agent, plugins: [plugin, { id: "storage", setup(beavory) { beavory.storage.register(createMemoryBackend()); } }] });
  await controller?.initialize();
  const session = mode === "Session" ? await controller!.createSession() : undefined;
  let threadId = session && (await session.thread.create()).id, streamId = "";
  const stored = () => backend.executions.get("streams", streamId);
  const idle = async () => { if (session) await vi.waitFor(() => expect(session.isIdle()).toBe(true)); };
  return {
    answering, stored,
    moment(wanted: Moment, act: () => void) {
      hookAsks = wanted === "tool.before hook";
      at = (moment) => { if (moment === wanted && (moment !== "tool stored" || asked)) act(); };
    },
    /** Resolves once the call has ended. */
    async call(signal: AbortSignal) {
      if (session) ({ streamId } = await session.followUp("question", { signal }));
      else ({ streamId, threadId } = await agent.generate("question", { signal }));
      await idle();
    },
    async answer(signal?: AbortSignal) {
      const interrupt = (await backend.executions.get("interrupts", (await backend.checkpoints.get((await backend.threads.get(threadId!))!.currentCheckpointId!))!.execution!.pendingInterruptId!)) as InterruptRecord;
      const resume = { interrupt, value: "yes" };
      if (session) await session.resume({ ...resume, signal } as never);
      else await agent.generate({ resume } as never, { signal } as never);
      await idle();
    },
    abort: () => session ? session.abort({ reason: "given up" }) : agent.abort(streamId, { reason: "given up" }),
    diagnostics: () => controller?.diagnostics ?? [],
    close: () => controller?.dispose() ?? agent.shutdown(),
  };
}
const quiet = () => new Promise((resolve) => setTimeout(resolve, 20));

describe.each(MODES)("the signal of a call: %s", (mode) => {
  const running: Moment[] = ["tool", ...(mode === "standalone Agent" ? [] : ["tool stored", "tool.before hook"] as const)];
  it.each(running)("cancels what runs, also when it would ask next (%s)", async (moment) => {
    const run = await setup(mode), { control, live } = observed(), cancelled = vi.fn();
    run.moment(moment, () => { cancelled(); control.abort("stop"); });
    await run.call(control.signal);
    expect(cancelled).toHaveBeenCalled();
    // A standalone Agent has stored nothing yet, or its end.
    const stored = await run.stored();
    if (mode !== "standalone Agent" || stored) expect(stored).toMatchObject({ status: "cancelled", reason: "stop" });
    expect(live.size).toBe(0);
    await run.close();
  });

  it("refuses a call whose signal is aborted already", async () => {
    const run = await setup(mode);
    await expect(run.call(AbortSignal.abort())).rejects.toMatchObject({ code: "Cancelled" });
    await run.close();
  });

  const suspending: Moment[] = ["question storing", "question stored", ...(mode === "standalone Agent" ? [] : ["suspended hook" as const])];
  it.each([...suspending, "waiting"] as const)("does nothing once the question is being stored: it can be answered (%s)", async (moment) => {
    const run = await setup(mode), { control, live } = observed(), acted = vi.fn(() => control.abort("late"));
    if (moment !== "waiting") run.moment(moment, acted);
    await run.call(control.signal);
    expect(live.size).toBe(0);
    if (moment === "waiting") acted();
    expect(acted).toHaveBeenCalled();
    await quiet();
    expect(await run.stored()).toMatchObject({ status: "suspended" });
    expect(run.diagnostics()).toEqual([]);
    run.moment("tool", () => { });
    const own = observed();
    await run.answer(own.control.signal);
    expect(await run.stored()).toMatchObject({ status: "completed" });
    expect(own.live.size).toBe(0);
    await run.close();
  });

  it("leaves the question to abort()", async () => {
    const run = await setup(mode), control = new AbortController();
    await run.call(control.signal);
    control.abort("late");
    await run.abort();
    expect(await run.stored()).toMatchObject({ status: "cancelled", reason: "given up" });
    await run.close();
  });

  it("the signal of the answer stops the resumed run, the first call's does not", async () => {
    const run = await setup(mode), first = new AbortController(), second = new AbortController();
    await run.call(first.signal);
    run.answering.hold = true;
    const answered = run.answer(second.signal);
    await run.answering.started.promise;
    first.abort("first call");
    await quiet();
    expect((await run.stored())?.status).toBe("running");
    second.abort("second call");
    await answered;
    expect(await run.stored()).toMatchObject({ status: "cancelled", reason: "second call" });
    await run.close();
  });
});
