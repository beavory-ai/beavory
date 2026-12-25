import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AssistantMessage, MessageCodec, type Agent, type Controller, type InterruptRecord, type Plugin, type StorageBackend } from "../src/index.js";
import { createMemoryBackend } from "../src/state/memory-backend.js";
import type { MockModelScript } from "../src/testing/mock-model.js";

const ASK: MockModelScript = { toolCalls: [{ name: "ask", input: {} }] }, WORK: MockModelScript = { toolCalls: [{ name: "work", input: {} }] };
/** Asks again after an answer; each process's MockModel numbers its own calls from the start. */
const ASK_AGAIN: MockModelScript = { response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "again", arguments: {} }])) } };
const DONE: MockModelScript = { text: "done" };

/** A database that several processes share; it outlives each of them. */
function database() {
  const backend = createMemoryBackend(), causes: string[] = [], commit = backend.commits.commit.bind(backend.commits);
  backend.close = async () => { };
  backend.commits.commit = async (batch, lease) => {
    const receipt = await commit(batch, lease);
    causes.push(batch.checkpoint.cause);
    return receipt;
  };
  return { backend, causes, id: randomUUID() };
}
type Database = ReturnType<typeof database>;
interface Options { scripts?: MockModelScript[]; id?: string; tools?: boolean; setup?: Plugin["setup"]; execute?: () => Promise<string> }
/** One server process: its own copy of the modules, so nothing but the database is shared. */
async function process({ backend, id }: Database, { scripts = [], id: agentId = id, tools = true, setup = () => { }, execute = async () => "ok" }: Options = {}) {
  vi.resetModules();
  const { Agent, Controller, defineTool } = await import("../src/index.js"), { MockModel } = await import("../src/testing/mock-model.js");
  const ask = defineTool({
    name: "ask", description: "Ask", inputSchema: z.object({}), payloadSchema: z.json(), responseSchema: z.object({ a: z.number() }),
    execute: (_input, context) => context.suspend({ q: 1 }), resume: () => "answered",
  });
  const runs: string[] = [], hooks: string[] = [];
  const work = defineTool({ name: "work", description: "Work", inputSchema: z.object({}), execute: async () => { runs.push("work"); return execute(); } });
  const agent = new Agent({ id: agentId, model: new MockModel(scripts), ...(tools ? { tools: { ask, work } } : {}) }) as unknown as Agent;
  const controller = new Controller({
    id: randomUUID(), agent, plugins: [
      { id: "kept", setup(beavory) { beavory.storage.register(backend); } },
      { id: "test", setup(beavory) { beavory.hook("stream.cancel", ({ payload }) => { hooks.push(payload.reason); }); return setup(beavory as never); } },
    ],
  }) as unknown as Controller;
  await controller.initialize();
  return { agent, controller, runs, hooks };
}
type Process = Awaited<ReturnType<typeof process>>;
type Owner = "agent" | "session";
interface Left { threadId: string; streamId: string; interrupt: InterruptRecord | null }
const stored = async ({ backend }: { backend: StorageBackend }, { streamId }: Left) => {
  const record = await backend.executions.get("streams", streamId);
  return `${record?.status}:${record?.reason}`;
};
const becomes = (session: Awaited<ReturnType<Controller["createSession"]>>, status: string) => vi.waitFor(() => expect(session.state.get().status).toBe(status));
/** Runs one input with the Agent or a Session until it lets go of the Thread. */
async function run({ agent, controller }: Process, owner: Owner = "agent", scope?: Record<string, string>): Promise<Left> {
  if (owner === "agent") return await agent.generate("question", { scope }) as Left;
  const session = await controller.createSession({ scope });
  const { id: threadId } = await session.thread.create(), { streamId } = await session.followUp("question");
  await vi.waitFor(() => expect(["suspended", "interrupted"]).toContain(session.state.get().status));
  return { threadId, streamId, interrupt: session.state.get().interrupt };
}
async function sessionOn({ controller }: Process, { threadId }: Left) {
  const session = await controller.createSession();
  await session.thread.switch(threadId);
  return session;
}
/** An execution that a process, now gone, left waiting for an answer. */
async function waiting(db: Database, owner: Owner = "agent", scope?: Record<string, string>): Promise<Left> {
  const gone = await process(db, { scripts: [ASK] });
  const left = await run(gone, owner, scope);
  await gone.controller.dispose();
  expect(await stored(db, left)).toBe("suspended:null");
  return left;
}

describe("agent.abort() of an execution that only storage holds", () => {
  it("cancels one that waits, without its tools, and frees the Thread", async () => {
    const db = database(), left = await waiting(db);
    const { agent, controller, hooks } = await process(db, { tools: false, scripts: [DONE] });
    try {
      const session = await sessionOn({ controller } as Process, left);
      const { streamId } = await session.followUp("next");
      await agent.abort(left.streamId, { reason: "too late" });
      expect(await stored(db, left)).toBe("cancelled:too late");
      expect(hooks).toEqual(["too late"]);
      expect(await db.backend.executions.get("interrupts", left.interrupt!.id)).toMatchObject({ status: "cancelled" });
      // Input of a Session that waited on the Thread runs.
      await becomes(session, "completed");
      expect(session.state.get().streamId).toBe(streamId);
      await expect(agent.abort(left.streamId)).rejects.toMatchObject({ code: "AlreadyTerminal" });
    } finally { await controller.dispose(); }
  });

  it.each(["the same process", "a new process"])("cancels one that ended interrupted, from %s, without running its tool again", async (from) => {
    const db = database(), first = await process(db, { scripts: [WORK], execute: async () => { throw new (await import("../src/index.js")).BeavoryError("StorageUnavailable", "down"); } });
    const left = await run(first);
    expect(await stored(db, left)).toMatch(/^interrupted/);
    let last = first;
    if (from === "a new process") {
      await first.controller.dispose();
      last = await process(db);
    }
    try {
      await last.agent.abort(left.streamId, { reason: "given up" });
      expect(await stored(db, left)).toBe("cancelled:given up");
      expect((await db.backend.executions.listRecords("tool_executions", left.threadId)).map((tool) => tool.result?.role)).toEqual(["tool"]);
      expect([...first.runs, ...(last === first ? [] : last.runs)]).toEqual(["work"]);
    } finally { await last.controller.dispose(); }
  });

  it("answers OwnerActive while another process runs it, which goes on, and cancels it once that process is lost", async () => {
    const db = database(), started = Promise.withResolvers<void>(), finish = Promise.withResolvers<string>();
    const busy = await process(db, { scripts: [WORK, DONE], execute: () => { started.resolve(); return finish.promise; } });
    const other = await process(db);
    try {
      const running = run(busy);
      await started.promise;
      const [thread] = (await db.backend.threads.page({})).items, streamId = thread!.activeStreamId!, before = db.causes.length;
      await expect(other.agent.abort(streamId)).rejects.toMatchObject({ code: "OwnerActive" });
      expect([db.causes.length, other.hooks]).toEqual([before, []]);
      finish.resolve("ok");
      expect(await running).toMatchObject({ status: "completed", streamId });
    } finally { await busy.controller.dispose(); await other.controller.dispose(); }
  });

  it("cancels one whose process was lost while it ran", async () => {
    const db = database(), { commits } = db.backend, commit = commits.commit, started = Promise.withResolvers<void>();
    const lost = await process(db, { scripts: [WORK], execute: () => { started.resolve(); return new Promise(() => { }); } });
    void run(lost).catch(() => { });
    await started.promise;
    const [thread] = (await db.backend.threads.page({})).items, streamId = thread!.activeStreamId!, left = { threadId: thread!.id, streamId, interrupt: null };
    const next = await process(db);
    try {
      expect(await stored(db, left)).toBe("running:null");
      // Its lease expires; the lost process never speaks again.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
      await next.agent.abort(streamId, { reason: "crashed" });
      expect(await stored(db, left)).toBe("cancelled:crashed");
      expect((await db.backend.executions.listRecords("tool_executions", left.threadId)).map(({ status }) => status)).toEqual(["interrupted"]);
    } finally { vi.useRealTimers(); commits.commit = commit; await next.controller.dispose(); }
  });

  it("does not cancel what another process continued meanwhile", async () => {
    const db = database(), left = await waiting(db), { ownership } = db.backend, acquire = ownership.acquire.bind(ownership);
    const one = await process(db), two = await process(db, { scripts: [ASK_AGAIN] });
    try {
      ownership.acquire = async (request) => {
        ownership.acquire = acquire;
        // Answered, and it asks again, before this abort gets its lease.
        await two.agent.generate({ resume: { interrupt: left.interrupt!, value: { a: 1 } } } as never);
        return acquire(request);
      };
      await expect(one.agent.abort(left.streamId)).rejects.toMatchObject({ code: "CommitConflict" });
      expect(await stored(db, left)).toBe("suspended:null");
      await one.agent.abort(left.streamId, { reason: "again" });
      expect(await stored(db, left)).toBe("cancelled:again");
    } finally { await one.controller.dispose(); await two.controller.dispose(); }
  });

  it("refuses another Agent's, one outside the scope and an unknown one, and says when it ended", async () => {
    const db = database(), left = await waiting(db, "agent", { tenant: "a" });
    const stranger = await process(db, { id: randomUUID() }), own = await process(db);
    try {
      await expect(stranger.agent.abort(left.streamId)).rejects.toMatchObject({ code: "StreamNotFound" });
      await expect(own.agent.abort(left.streamId, { scope: { tenant: "b" } })).rejects.toMatchObject({ code: "StreamNotFound" });
      await expect(own.agent.abort("missing")).rejects.toMatchObject({ code: "StreamNotFound" });
      await expect(own.agent.abort(left.streamId, { reason: "\0" })).rejects.toMatchObject({ code: "InvalidData" });
      expect(await stored(db, left)).toBe("suspended:null");
      expect([stranger.hooks, own.hooks]).toEqual([[], []]);
      await own.agent.abort(left.streamId, { scope: { tenant: "a" } });
      expect(await stored(db, left)).toBe("cancelled:Cancelled");
      await expect(own.agent.abort(left.streamId, { scope: { tenant: "b" } })).rejects.toMatchObject({ code: "StreamNotFound" });
    } finally { await stranger.controller.dispose(); await own.controller.dispose(); }
  });

  it("throws Disposed after the Controller is disposed", async () => {
    const db = database(), left = await waiting(db), { agent, controller, hooks } = await process(db);
    await controller.dispose();
    await expect(agent.abort(left.streamId)).rejects.toMatchObject({ code: "Disposed" });
    expect([await stored(db, left), hooks]).toEqual(["suspended:null", []]);
  });

  it("rejects when the end cannot be stored, and can be asked again", async () => {
    const db = database(), left = await waiting(db), { agent, controller } = await process(db), { commits } = db.backend, commit = commits.commit;
    try {
      commits.commit = async () => { throw Object.assign(new Error("down"), { code: "X" }); };
      await expect(agent.abort(left.streamId, { reason: "first" })).rejects.toThrow("down");
      commits.commit = commit;
      expect(await stored(db, left)).toBe("suspended:null");
      await agent.abort(left.streamId, { reason: "second" });
      expect(await stored(db, left)).toBe("cancelled:second");
    } finally { await controller.dispose(); }
  });

  it("shares one cancel between two aborts", async () => {
    const db = database(), left = await waiting(db), { agent, controller, hooks } = await process(db);
    try {
      await Promise.all([agent.abort(left.streamId, { reason: "one" }), agent.abort(left.streamId, { reason: "two" })]);
      expect([await stored(db, left), hooks]).toEqual(["cancelled:one", ["one"]]);
    } finally { await controller.dispose(); }
  });

  it.each(["resume", "recover"] as const)("meets a %s that is on its way in one end", async (kind) => {
    const db = database(), left = await waiting(db), { agent, controller } = await process(db, { scripts: [DONE] });
    try {
      const continued = agent.generate((kind === "resume" ? { resume: { interrupt: left.interrupt!, value: { a: 1 } } } : { recover: left && { threadId: left.threadId, streamId: left.streamId } }) as never)
        .then(({ status }) => status, (error) => error.code as string);
      await agent.abort(left.streamId, { reason: "stop" });
      await continued;
      expect(await stored(db, left)).toBe("cancelled:stop");
    } finally { await controller.dispose(); }
  });
});

describe("who runs an execution, as stored", () => {
  it.each(["suspended", "interrupted"])("keeps a Session's %s execution from the Agent, before and after a restart", async (status) => {
    const db = database(), first = await process(db, {
      scripts: [status === "suspended" ? ASK : WORK], execute: async () => { throw new (await import("../src/index.js")).BeavoryError("StorageUnavailable", "down"); },
    });
    const left = await run(first, "session"), target = { recover: { threadId: left.threadId, streamId: left.streamId } };
    await expect(first.agent.abort(left.streamId)).rejects.toMatchObject({ code: "StreamNotFound" });
    await first.controller.dispose();
    const next = await process(db);
    try {
      await expect(next.agent.abort(left.streamId)).rejects.toMatchObject({ code: "StreamNotFound" });
      await expect(next.agent.generate(target)).rejects.toMatchObject({ code: "StreamNotFound" });
      if (left.interrupt) await expect(next.agent.generate({ resume: { interrupt: left.interrupt, value: { a: 1 } } } as never)).rejects.toMatchObject({ code: "StreamNotFound" });
      expect(await stored(db, left)).toMatch(new RegExp("^" + status));
      await (await sessionOn(next, left)).abort({ reason: "session" });
      expect(await stored(db, left)).toBe("cancelled:session");
      await expect(next.agent.generate(target)).rejects.toMatchObject({ code: "AlreadyTerminal" });
    } finally { await next.controller.dispose(); }
  });

  it("keeps a Session's execution from the Agent also once that Session is closed", async () => {
    const db = database(), only = await process(db, { scripts: [ASK] }), session = await only.controller.createSession();
    try {
      const { id: threadId } = await session.thread.create(), { streamId } = await session.followUp("question");
      await becomes(session, "suspended");
      await session.dispose();
      await expect(only.agent.abort(streamId)).rejects.toMatchObject({ code: "StreamNotFound" });
      const again = await sessionOn(only, { threadId, streamId, interrupt: null });
      await again.abort({ reason: "opened again" });
      expect(await stored(db, { threadId, streamId, interrupt: null })).toBe("cancelled:opened again");
    } finally { await only.controller.dispose(); }
  });

  it("lets the Agent retry a Session's failed execution, and then abort it", async () => {
    const db = database(), first = await process(db, { scripts: [{ error: new Error("provider down") }] });
    const session = await first.controller.createSession(), { id: threadId } = await session.thread.create(), { streamId } = await session.followUp("question");
    await becomes(session, "failed");
    await first.controller.dispose();
    const second = await process(db, { scripts: [ASK] });
    expect(await second.agent.generate({ recover: { threadId, streamId } })).toMatchObject({ status: "suspended" });
    await second.controller.dispose();
    const third = await process(db);
    try {
      await third.agent.abort(streamId);
      expect(await stored(db, { threadId, streamId, interrupt: null })).toBe("cancelled:Cancelled");
    } finally { await third.controller.dispose(); }
  });

  it.each(["resume", "recover"] as const)("moves to the Session that takes a direct execution over with %s", async (kind) => {
    const db = database(), left = await waiting(db), second = await process(db, { scripts: [ASK_AGAIN] }), session = await sessionOn(second, left);
    const before = db.causes.length;
    await (kind === "resume" ? session.resume({ interrupt: left.interrupt!, value: { a: 1 } }) : session.recover({ streamId: left.streamId }));
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    await becomes(session, "suspended");
    if (kind === "recover") {
      // Only the change of owner is stored; the same recover again stores nothing.
      expect(db.causes.slice(before)).toEqual(["ExecutionTransition"]);
      await session.recover({ streamId: left.streamId });
      await vi.waitFor(() => expect(session.isIdle()).toBe(true));
      expect(db.causes.length).toBe(before + 1);
    }
    await expect(second.agent.abort(left.streamId)).rejects.toMatchObject({ code: "StreamNotFound" });
    await second.controller.dispose();
    const third = await process(db);
    try {
      await expect(third.agent.abort(left.streamId)).rejects.toMatchObject({ code: "StreamNotFound" });
      expect(await stored(db, left)).toBe("suspended:null");
    } finally { await third.controller.dispose(); }
  });

  it.each(["agent", "session"] as const)("is what counts after a signal reaches the waiting execution of a lost process (%s)", async (owner) => {
    const db = database(), left = await waiting(db, owner), next = await process(db);
    try {
      await sessionOn(next, left);
      await next.agent.sendSignal({ threadId: left.threadId, content: "hurry" });
      const aborting = next.agent.abort(left.streamId, { reason: "after" });
      if (owner === "session") await expect(aborting).rejects.toMatchObject({ code: "StreamNotFound" });
      else await aborting;
      expect(await stored(db, left)).toBe(owner === "session" ? "suspended:null" : "cancelled:after");
    } finally { await next.controller.dispose(); }
  });

  it("is not copied to a fork, which has no execution", async () => {
    const db = database(), { agent, controller } = await process(db, { scripts: [DONE] });
    try {
      const left = await run({ agent, controller } as Process), session = await sessionOn({ agent, controller } as Process, left);
      expect(await (await session.thread.get(left.threadId))!.getStream(left.streamId)).toMatchObject({ directAgentId: agent.id });
      const fork = await session.thread.fork();
      expect((await fork.listStreams()).items).toEqual([]);
    } finally { await controller.dispose(); }
  });
});
