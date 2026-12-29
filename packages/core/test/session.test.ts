import { createThread } from "../src/state/thread-operations.js";
import {
  session as sessionHooks,
  thread as threadHooks,
  stream as streamHooks,
  model as modelHooks,
  diagnostic,
  stateChanged,
} from "../src/index.js";
import { aggregateUsage } from "../src/trace/usage.js";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AssistantMessage,
  HumanMessage,
  MessageCodec,
  createTool,
  defineInterruption,
  ToolDecision,
  createMemoryBackend,
} from "../src/index.js";
import { Agent, Controller } from "../src/index.js";
import { MockModel } from "../src/testing/mock-model.js";
import { fixture } from "./test-fixture.js";
import type { MockModelScript } from "@beavory/core/testing";

const OUTCOME_FIELDS = ["status", "reason", "usage", "interrupt", "error"] as const;
function pick(value: object, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((key) => [key, (value as Record<string, unknown>)[key]]));
}
function toolCall(name: string): MockModelScript {
  return { response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: name, toolCallId: "call", arguments: {} }])) } };
}
/** A tool that waits until released, ignoring its signal like a slow external call. */
function blockingTool() {
  const running = Promise.withResolvers<string>();
  const release = Promise.withResolvers<string>();
  const tool = createTool({
    name: "block", description: "Block", inputSchema: z.object({}),
    execute: (_input, context) => { running.resolve(context.streamId); return release.promise; },
  });
  const plugin = { id: "block", setup(beavory: import("../src/index.js").PluginContext) { beavory.tools.register(tool); } };
  return { plugin, running: running.promise, release: release.resolve };
}
function userTexts(calls: readonly { messages: readonly { role: string; content: readonly unknown[] }[] }[]) {
  return calls.map((call) => call.messages.filter((message) => message.role === "user").at(-1)?.content[0]);
}

function boundary(session: import("../src/session.js").Session, type: string) {
  return new Promise<any>((resolve) => {
    const off = session.subscribe((event) => {
      if (event.type === type) {
        off();
        resolve(event);
      }
    });
  });
}
it.each(["resume", "recover"] as const)("holds Session controls while %s reads its checkpoint", async operation => {
  const backend = createMemoryBackend();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const pause = defineInterruption({
    id: "control-pause", version: 1,
    responseSchema: z.boolean(),
    resolve: () => ToolDecision.allow(),
  });
  const { controller } = await fixture([{ text: "answer A" }], [{
    id: "pause", setup(beavory) {
      beavory.storage.register(backend);
      beavory.interruptions.register(pause);
      beavory.hook(streamHooks.before, (_, context) => context.suspend(pause));
    },
  }]);
  let continuing: Promise<unknown> | undefined;
  try {
    const session = await controller.createSession();
    const other = await session.thread.create();
    const selected = await session.thread.create();
    const suspended = boundary(session, streamHooks.suspended);
    await session.followUp("question A");
    const event = await suspended;
    await new Promise<void>(resolve => setImmediate(resolve));
    const read = backend.checkpoints.get.bind(backend.checkpoints);
    let hold = true;
    backend.checkpoints.get = async id => {
      const checkpoint = await read(id);
      if (hold) { hold = false; entered.resolve(); await gate.promise; }
      return checkpoint;
    };
    continuing = operation === "resume"
      ? session.resume({ interrupt: { id: event.payload.interrupt.id }, value: true })
      : session.recover({ streamId: event.streamId });
    await entered.promise;
    try {
      await expect(session.thread.switch(other.id).then(() => undefined)).rejects.toMatchObject({ code: "SessionBusy" });
      await expect(session.dispose()).rejects.toMatchObject({ code: "SessionBusy" });
      await expect(session.followUp("wrong thread")).rejects.toMatchObject({ code: "SessionBusy" });
    } finally { gate.resolve(); }
    await continuing;
    expect(session.thread.getId()).toBe(selected.id);
    expect(session.state.get().messages[0]!.content).toEqual([{ type: "text", text: "question A" }]);
  } finally { gate.resolve(); await continuing; await controller.dispose(); }
});

it("bounds retained diagnostics while delivering every diagnostic event", async () => {
  const seen: string[] = [];
  const { controller } = await fixture([], [{
    id: "diagnostics", setup(beavory) {
      beavory.hook(diagnostic, event => { seen.push(event.payload.error.message); });
    },
  }]);
  try {
    const session = await controller.createSession();
    let count = 0;
    session.subscribe(threadHooks.started, () => { throw Error("failure-" + count++); });
    for (let index = 0; index < 120; index++) await session.thread.create();
    expect(seen).toHaveLength(120);
    expect(seen[0]).toBe("failure-0");
    expect(seen.at(-1)).toBe("failure-119");
    expect(controller.diagnostics).toHaveLength(100);
    expect(controller.diagnostics[0]!.message).toBe("failure-20");
    expect(controller.diagnostics.at(-1)!.message).toBe("failure-119");
  } finally { await controller.dispose(); }
});

it.each([false, true])("rejects follow-up racing with a pending thread switch (admission already reading: %s)", async reading => {
  const backend = createMemoryBackend();
  const write = backend.sessions.compareAndSet.bind(backend.sessions);
  const read = backend.sessions.get.bind(backend.sessions);
  let holdWrite = false, holdRead = false;
  let enteredWrite!: () => void, enteredRead!: () => void;
  let releaseWrite!: () => void, releaseRead!: () => void;
  const writing = new Promise<void>(resolve => { enteredWrite = resolve; });
  const readingCurrent = new Promise<void>(resolve => { enteredRead = resolve; });
  const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
  const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
  backend.sessions.compareAndSet = async (value, revision) => {
    if (holdWrite) { enteredWrite(); await writeGate; }
    return write(value, revision);
  };
  backend.sessions.get = async (...args) => {
    const value = await read(...args);
    if (holdRead) { holdRead = false; enteredRead(); await readGate; }
    return value;
  };
  const { controller, provider } = await fixture([{ text: "ok" }], [{
    id: "gated-session", setup(beavory) { beavory.storage.register(backend); },
  }]);
  try {
    const session = await controller.createSession();
    const old = await session.thread.create();
    const next = await session.thread.create();
    await session.thread.switch(old.id);
    let admission: Promise<unknown> | undefined;
    if (reading) {
      holdRead = true;
      admission = session.followUp("racing input");
      await readingCurrent;
    }
    holdWrite = true;
    const switching = session.thread.switch(next.id);
    await writing;
    admission ??= session.followUp("racing input");
    const rejected = expect(admission).rejects.toMatchObject({ code: "SessionBusy" });
    releaseRead();
    try { await rejected; }
    finally { releaseWrite(); await switching; }
    expect(provider.calls).toHaveLength(0);
    expect(session.followUp.isEmpty()).toBe(true);
    expect(session.thread.getId()).toBe(next.id);
    const done = boundary(session, streamHooks.end);
    const receipt = await session.followUp("valid input");
    expect(receipt.threadId).toBe(next.id);
    await done;
    expect(provider.calls).toHaveLength(1);
  } finally { releaseRead(); releaseWrite(); await controller.dispose(); }
});
it("isolates sync and async subscribers while delivering the same session event", async () => {
  const { controller } = await fixture();
  try {
    const session = await controller.createSession(),
      seen: string[] = [];
    session.subscribe(threadHooks.started, () => {
      throw Error("sync subscriber");
    });
    session.subscribe(threadHooks.started, async () => {
      throw Error("async subscriber");
    });
    session.subscribe(threadHooks.started, (event) => {
      seen.push(event.payload.id);
    });
    const thread = await session.thread.create();
    expect(seen).toEqual([thread.id]);
    expect(controller.diagnostics).toMatchObject([
      {
        source: "application",
        eventId: threadHooks.started,
        message: "sync subscriber",
      },
      {
        source: "application",
        eventId: threadHooks.started,
        message: "async subscriber",
      },
    ]);
  } finally {
    await controller.dispose();
  }
});
it("closes despite observer errors and rejects work during and after disposal", async () => {
  const { controller, provider } = await fixture(
    [{ text: "ok" }],
    [
      {
        id: "close",
        setup(beavory) {
          beavory.hook(sessionHooks.closed, () => { throw Error("close observer failed"); });
        },
      },
    ],
  );
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const closing = session.dispose();
    await expect(
      session.followUp(new HumanMessage("during close")),
    ).rejects.toMatchObject({ code: "Disposed" });
    await expect(session.thread.create()).rejects.toMatchObject({
      code: "Disposed",
    });
    expect(provider.calls).toHaveLength(0);
    await closing;
    expect(session.isDisposed()).toBe(true);
    expect(controller.diagnostics.some(error => error.message === "close observer failed")).toBe(true);
    await expect(
      session.followUp(new HumanMessage("after close")),
    ).rejects.toMatchObject({ code: "Disposed" });
  } finally {
    await controller.dispose();
  }
});
it("routes events per Session and drains accepted input FIFO after closing the prior attachment", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const created: string[] = [];
  const { controller, provider } = await fixture(
    [{ text: "one", gate }, { text: "two" }],
    [
      {
        id: "creation",
        setup(beavory) {
          beavory.hook(sessionHooks.created, (_event, ctx) => {
            created.push(ctx.sessionId!);
          });
        },
      },
    ],
  );
  try {
    const a = await controller.createSession({ scope: { user: "u" } }),
      b = await controller.createSession({ scope: { user: "u" } });
    expect(created).toEqual([a.id, b.id]);
    await a.thread.create();
    expect(b.thread.getId()).toBeNull();
    let otherEvents = 0;
    b.subscribe(() => {
      otherEvents++;
    });
    const first = a.followUp(new HumanMessage("first"));
    await first;
    await a.model.switch("mock/second");
    const second = await a.followUp(new HumanMessage("second"));
    expect(second.threadId).toBe(a.thread.getId());
    await expect(a.thread.create()).rejects.toMatchObject({
      code: "SessionBusy",
    });
    await expect(a.dispose()).rejects.toMatchObject({ code: "SessionBusy" });
    const done = new Promise<void>((resolve) => {
      let count = 0;
      const off = a.subscribe(streamHooks.end, () => {
        if (++count === 2) {
          off();
          resolve();
        }
      });
    });
    release();
    await done;
    expect(
      provider.calls.map(
        (c) => c.messages.filter((m) => m.role === "user").at(-1)?.content[0],
      ),
    ).toEqual([
      { type: "text", text: "first" },
      { type: "text", text: "second" },
    ]);
    expect(provider.calls.map((c) => c.model.modelId)).toEqual([
      "test",
      "second",
    ]);
    expect(otherEvents).toBe(0);
  } finally {
    release();
    await controller.dispose();
  }
});
it("holds queued input while suspended, preserves it on invalid resume, then drains", async () => {
  const question = defineInterruption({
    id: "approve",
    version: 1,
    responseSchema: z.boolean(),
    resolve: () => ToolDecision.allow(),
  });
  let asks = 0;
  const { controller, provider } = await fixture(
    [{ text: "one" }, { text: "two" }],
    [
      {
        id: "approval",
        setup(beavory) {
          beavory.interruptions.register(question);
          beavory.hook(streamHooks.before, (_e, context) =>
            ++asks === 1 ? context.suspend(question) : ToolDecision.allow(),
          );
        },
      },
    ],
  );
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const pending = boundary(session, streamHooks.suspended);
    await session.followUp(new HumanMessage("one"));
    await session.followUp(new HumanMessage("two"));
    const event = await pending;
    expect(provider.calls).toHaveLength(0);
    await expect(
      session.resume({
        interrupt: { id: event.payload.interrupt.id },
        value: "wrong",
      }),
    ).rejects.toMatchObject({ code: "InvalidData" });
    expect(provider.calls).toHaveLength(0);
    const done = new Promise<void>((resolve) => {
      let count = 0;
      const off = session.subscribe(streamHooks.end, () => {
        if (++count === 2) {
          off();
          resolve();
        }
      });
    });
    const receipt = await session.resume({
      interrupt: { id: event.payload.interrupt.id },
      value: true,
    });
    expect(receipt.streamId).toBe(event.streamId);
    await done;
    expect(provider.calls).toHaveLength(2);
  } finally {
    await controller.dispose();
  }
});
it("accepts a follow-up from a terminal observer after releasing the prior lease", async () => {
  const backend = createMemoryBackend(),
    releaseLease = backend.ownership.release.bind(backend.ownership);
  let hold = false,
    unlock!: () => void,
    arrive!: () => void;
  const held = new Promise<void>((r) => (unlock = r)),
    reached = new Promise<void>((r) => (arrive = r));
  backend.ownership.release = async (lease) => {
    if (hold) {
      hold = false;
      arrive();
      await held;
    }
    return releaseLease(lease);
  };
  const { controller, provider } = await fixture(
    [{ text: "one" }, { text: "two" }],
    [
      {
        id: "slow-release",
        setup(beavory) {
          beavory.storage.register(backend);
        },
      },
    ],
  );
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const done = new Promise<void>((resolve, reject) => {
      let turns = 0;
      session.subscribe((event) => {
        if (event.type === streamHooks.error)
          reject(Error(event.payload.error.code));
        if (event.type === streamHooks.end) {
          if (++turns === 1) {
            hold = true;
            void session.followUp(new HumanMessage("two"));
          } else resolve();
        }
      });
    });
    void done.catch(() => { });
    await session.followUp(new HumanMessage("one"));
    await reached;
    await new Promise((r) => setImmediate(r));
    unlock();
    await done;
    expect(provider.calls).toHaveLength(2);
  } finally {
    unlock();
    await controller.dispose();
  }
});
it("discards queued input on cancellation and preserves selection when switching fails", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { controller, provider } = await fixture([{ gate, text: "never" }]);
  try {
    const session = await controller.createSession({ scope: { user: "a" } });
    const thread = await session.thread.create();
    const foreign = await createThread(controller, { scope: { user: "b" } });
    await expect(session.thread.switch(foreign.id)).rejects.toMatchObject({
      code: "ThreadNotFound",
    });
    expect(session.thread.getId()).toBe(thread.id);
    const started = boundary(session, modelHooks.start);
    await session.followUp(new HumanMessage("first"));
    await started;
    await session.followUp(new HumanMessage("queued"));
    const discarded = boundary(session, sessionHooks.input.discarded);
    await session.abort();
    expect((await discarded).payload.cause).toBe("cancelled");
    expect(provider.calls).toHaveLength(1);
  } finally {
    release();
    await controller.dispose();
  }
});
it("discards queued inputs with lower-case causes", async () => {
  const discardCause = async (
    scripts: Parameters<typeof fixture>[0],
    leave: (session: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["controller"]["createSession"]>>) => Promise<unknown>,
  ) => {
    const { controller } = await fixture(scripts);
    try {
      const session = await controller.createSession({ scope: { user: "a" } });
      await session.thread.create();
      const started = boundary(session, modelHooks.start);
      await session.followUp(new HumanMessage("first"));
      await started;
      await session.followUp(new HumanMessage("queued"));
      const discarded = boundary(session, sessionHooks.input.discarded);
      await leave(session);
      return (await discarded).payload.cause;
    } finally {
      await controller.dispose();
    }
  };
  const gate = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  try {
    const failing = [{ gate: gate.promise, error: new Error("provider failed") }];
    expect(await discardCause(failing, async () => gate.resolve())).toBe("failed");
    const waiting = [{ gate: held.promise, text: "never" }];
    expect(await discardCause(waiting, (session) => session.abort())).toBe("cancelled");
    const closing = Promise.withResolvers<void>();
    const closeScripts = [{ gate: closing.promise, text: "first answer" }];
    // dispose() refuses active work, so close like Controller shutdown does: the queue is dropped once the answer ends.
    expect(await discardCause(closeScripts, async (session) => {
      const closed = session.close();
      closing.resolve();
      await closed;
    })).toBe("closed");
  } finally {
    gate.resolve();
    held.resolve();
  }
});
it("ends an in-flight tool call on explicit abort and keeps the same thread available", async () => {
  const running = Promise.withResolvers<string>();
  const toolReturn = Promise.withResolvers<string>();
  let calls = 0;
  let reconciliations = 0;
  const { controller, provider } = await fixture([
    {
      response: {
        message: MessageCodec.encode(new AssistantMessage([
          { type: "tool-call", toolName: "write", toolCallId: "write-1", arguments: {} },
        ]))
      }
    },
    { text: "next answer" },
  ], [{
    id: "cancel-write",
    setup(beavory) {
      beavory.tools.register(createTool({
        name: "write", description: "Write a file", inputSchema: z.object({}),
        async execute(_, context) {
          calls++;
          running.resolve(context.streamId);
          return toolReturn.promise;
        },
        recovery: {
          idempotencyKey: (_, { id }) => id,
          async reconcile() { reconciliations++; return { status: "unknown" }; },
        },
      }));
    },
  }]);
  try {
    const session = await controller.createSession();
    const thread = await session.thread.create();
    const errors: string[] = [];
    const off = session.subscribe(streamHooks.error, (event) => { errors.push(event.payload.error.code); });
    try {
      await session.followUp("Run the write tool");
      const id = await running.promise;
      await session.abort({ reason: "Esc" });
      expect((await thread.getStream(id))?.status).toBe("cancelled");
      expect((await thread.snapshot()).activeStreamId).toBeNull();
      expect(errors).toEqual([]);
      expect(reconciliations).toBe(0);
      expect(provider.calls).toHaveLength(1);

      const ended = boundary(session, streamHooks.end);
      await session.followUp("What happened?");
      await ended;
      expect(session.thread.getId()).toBe(thread.id);
      expect(provider.calls[1]?.messages).toContainEqual(expect.objectContaining({
        role: "tool", toolCallId: "write-1",
        content: [{ type: "text", text: expect.stringContaining("effects may already have been applied") }],
      }));
      expect(calls).toBe(1);
    } finally { off(); }
  } finally {
    toolReturn.resolve("late result");
    await controller.dispose();
  }
});
it("forks without selecting and allows suspended state to survive Session disposal and reattachment", async () => {
  const question = defineInterruption({
    id: "pause",
    version: 1,
    responseSchema: z.unknown(),
    resolve: () => ToolDecision.allow(),
  });
  const { controller } = await fixture(
    [{ text: "done" }],
    [
      {
        id: "pause",
        setup(beavory) {
          beavory.interruptions.register(question);
          beavory.hook(streamHooks.before, (_e, ctx) =>
            ctx.suspend(question),
          );
        },
      },
    ],
  );
  try {
    const session = await controller.createSession({ scope: { user: "u" } }),
      thread = await session.thread.create();
    const fork = await session.thread.fork();
    expect(fork.id).not.toBe(thread.id);
    expect(session.thread.getId()).toBe(thread.id);
    const pending = boundary(session, streamHooks.suspended);
    await session.followUp(new HumanMessage("ask"));
    const event = await pending;
    await session.dispose();
    const next = await controller.createSession({ scope: { user: "u" } });
    await next.thread.switch(thread.id);
    const done = boundary(next, streamHooks.end);
    const receipt = await next.resume({
      interrupt: { id: event.payload.interrupt.id },
      value: {},
    });
    expect(receipt.streamId).toBe(event.streamId);
    await done;
    if (false) {
      next.id satisfies string;
      // @ts-expect-error Session uses subscription
      next.stream({});
      // @ts-expect-error only Controller initializes
      next.initialize();
      // @ts-expect-error no per-operation scope override
      next.thread.create({ scope: { user: "other" } });
    }
  } finally {
    await controller.dispose();
  }
});

it("returns the stream id of a queued follow-up", async () => {
  const { controller } = await fixture([{ text: "answer" }]);
  try {
    const session = await controller.createSession();
    const thread = await session.thread.create();
    const started = boundary(session, streamHooks.started);
    const ended = boundary(session, streamHooks.end);
    const receipt = await session.followUp("question");
    expect(receipt).toEqual({ streamId: expect.any(String), threadId: thread.id });
    expect((await started).streamId).toBe(receipt.streamId);
    const end = await ended;
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    const state = session.state.get();
    expect(state.streamId).toBe(receipt.streamId);
    expect(pick(state, OUTCOME_FIELDS)).toEqual(pick(end.payload, OUTCOME_FIELDS));
    expect(await thread.getStream(receipt.streamId)).toMatchObject({ status: "completed", reason: null, error: null });
  } finally { await controller.dispose(); }
});

it("discards a queued follow-up whose signal aborts", async () => {
  const blocker = blockingTool();
  const { controller, provider } = await fixture(
    [toolCall("block"), { text: "A done" }, { text: "C done" }],
    [blocker.plugin],
  );
  try {
    const session = await controller.createSession();
    const thread = await session.thread.create();
    await session.followUp("A");
    await blocker.running;
    const abort = new AbortController();
    const b = await session.followUp("B", { signal: abort.signal });
    expect(session.followUp.count()).toBe(1);
    const discarded = boundary(session, sessionHooks.input.discarded);
    abort.abort("changed my mind");
    expect((await discarded).payload).toEqual({ receipt: b, cause: "cancelled" });
    expect(session.followUp.isEmpty()).toBe(true);
    expect(session.state.get().queuedInputs).toBe(0);
    const c = await session.followUp("C");
    const ends: string[] = [];
    session.subscribe(streamHooks.end, (event) => { ends.push(event.streamId!); });
    blocker.release("ok");
    await vi.waitFor(() => expect(ends).toContain(c.streamId));
    expect(await thread.getStream(b.streamId)).toBeNull();
    expect(userTexts(provider.calls)).toEqual([
      { type: "text", text: "A" },
      { type: "text", text: "A" },
      { type: "text", text: "C" },
    ]);
  } finally { blocker.release("late"); await controller.dispose(); }
});

it("cancels a running follow-up through its signal", async () => {
  const blocker = blockingTool();
  const { controller } = await fixture([toolCall("block"), { text: "unused" }], [blocker.plugin]);
  try {
    const session = await controller.createSession();
    const thread = await session.thread.create();
    const abort = new AbortController();
    const receipt = await session.followUp("go", { signal: abort.signal });
    await blocker.running;
    const ended = boundary(session, streamHooks.end);
    abort.abort("user stop");
    expect((await ended).payload).toMatchObject({ status: "cancelled", reason: "user stop" });
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    expect(session.state.get()).toMatchObject({ status: "cancelled", reason: "user stop" });
    expect(await thread.getStream(receipt.streamId)).toMatchObject({ status: "cancelled", reason: "user stop" });
  } finally { blocker.release("late"); await controller.dispose(); }
});

it("applies per-call model, context and limits to one follow-up", async () => {
  const contexts: unknown[] = [];
  const blocker = blockingTool();
  const { controller, provider } = await fixture(
    [{ text: "first" }, toolCall("block"), { text: "unused" }],
    [blocker.plugin, {
      id: "context-observer",
      setup(beavory) { beavory.hook(streamHooks.started, (_event, context) => { contexts.push(context.context); }); },
    }],
  );
  try {
    const session = await controller.createSession();
    const thread = await session.thread.create();
    const before = session.model.info();
    const ended = boundary(session, streamHooks.end);
    await session.followUp("one", { model: "other-model", modelOptions: { temperature: 0.5 }, context: { tenant: "acme" } });
    await ended;
    expect(provider.calls[0]!.model.modelId).toBe("other-model");
    expect(provider.calls[0]!.options).toMatchObject({ temperature: 0.5 });
    expect(contexts).toEqual([{ tenant: "acme" }]);
    expect(session.model.info()).toEqual(before);
    // A per-call limit applies to that follow-up only: one tool call stops it.
    const stopped = boundary(session, streamHooks.end);
    blocker.release("ok");
    await session.followUp("two", { limits: { maxTurns: 1 } });
    expect((await stopped).payload).toMatchObject({ status: "stopped", reason: "MaxTurns" });
    expect(provider.calls[1]!.model.modelId).toBe("test");
    expect(provider.calls).toHaveLength(2);
    await expect(session.followUp("bad", { limits: { maxTurns: 0 } })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    expect(session.followUp.isEmpty()).toBe(true);
    void thread;
  } finally { blocker.release("late"); await controller.dispose(); }
});

it("resumes with { interrupt, value } and aborts with { reason }", async () => {
  const question = defineInterruption({
    id: "approve", version: 1, responseSchema: z.boolean(), resolve: () => ToolDecision.allow(),
  });
  const blocker = blockingTool();
  let asks = 0;
  const { controller, provider } = await fixture([toolCall("block"), { text: "unused" }], [blocker.plugin, {
    id: "approval",
    setup(beavory) {
      beavory.interruptions.register(question);
      beavory.hook(streamHooks.before, (_e, context) => (++asks === 1 ? context.suspend(question) : ToolDecision.allow()));
    },
  }]);
  try {
    const session = await controller.createSession();
    const thread = await session.thread.create();
    const suspended = boundary(session, streamHooks.suspended);
    const receipt = await session.followUp("go");
    const event = await suspended;
    const resumed = await session.resume({ interrupt: event.payload.interrupt, value: true, model: "resumed-model" });
    expect(resumed).toEqual(receipt);
    await blocker.running;
    expect(provider.calls[0]!.model.modelId).toBe("resumed-model");
    // An empty reason records the default, as agent.abort and a signal aborted with one do.
    await session.abort({ reason: "" });
    expect(await thread.getStream(receipt.streamId)).toMatchObject({ status: "cancelled", reason: "Cancelled" });
  } finally { blocker.release("late"); await controller.dispose(); }
});

it("applies per-call modelOptions on resume and recover", async () => {
  const question = defineInterruption({
    id: "approve", version: 1, responseSchema: z.boolean(), resolve: () => ToolDecision.allow(),
  });
  let asks = 0;
  const { controller, provider } = await fixture([{ text: "done" }], [{
    id: "approval",
    setup(beavory) {
      beavory.interruptions.register(question);
      beavory.hook(streamHooks.before, (_e, context) => (++asks === 1 ? context.suspend(question) : ToolDecision.allow()));
    },
  }]);
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const suspended = boundary(session, streamHooks.suspended);
    await session.followUp("go");
    const event = await suspended;
    const again = boundary(session, streamHooks.suspended);
    await session.recover({ streamId: event.streamId, modelOptions: { temperature: 0.1 } });
    await again;
    const ended = boundary(session, streamHooks.end);
    await session.resume({ interrupt: event.payload.interrupt, value: true, modelOptions: { topP: 0.2 } });
    await ended;
    expect(provider.calls[0]!.options).toMatchObject({ temperature: 0.1, topP: 0.2 });
  } finally { await controller.dispose(); }
});

it("applies per-call model and context on recover, whose signal no longer cancels once it suspends again", async () => {
  const question = defineInterruption({
    id: "approve", version: 1, responseSchema: z.boolean(), resolve: () => ToolDecision.allow(),
  });
  let asks = 0;
  const contexts: unknown[] = [];
  const { controller, provider } = await fixture([{ text: "done" }], [{
    id: "approval",
    setup(beavory) {
      beavory.interruptions.register(question);
      beavory.hook(streamHooks.before, (_e, context) => (++asks === 1 ? context.suspend(question) : ToolDecision.allow()));
      beavory.hook(streamHooks.suspended, (_e, context) => { contexts.push(context.context); });
    },
  }]);
  try {
    const session = await controller.createSession();
    const thread = await session.thread.create();
    const suspended = boundary(session, streamHooks.suspended);
    const receipt = await session.followUp("go");
    const event = await suspended;
    const again = boundary(session, streamHooks.suspended);
    const abort = new AbortController();
    await session.recover({ streamId: event.streamId, model: "recovered-model", context: { from: "recover" }, signal: abort.signal });
    await again;
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    // The recover call ended with the suspension; resume and recover take their own signal.
    abort.abort("late");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await thread.getStream(receipt.streamId)).toMatchObject({ status: "suspended" });
    const ended = boundary(session, streamHooks.end);
    await session.resume({ interrupt: event.payload.interrupt, value: true });
    expect((await ended).payload.status).toBe("completed");
    expect(contexts.at(-1)).toEqual({ from: "recover" });
    expect(provider.calls.map((call) => call.model.modelId)).toEqual(["recovered-model"]);
  } finally { await controller.dispose(); }
});

it("abort called from a hook of the same follow-up does not wait for itself", async () => {
  const blocker = blockingTool();
  let session!: import("../src/session.js").Session;
  let aborted: Promise<void> | undefined;
  const { controller } = await fixture([toolCall("block"), { text: "unused" }], [blocker.plugin, {
    id: "abort-in-hook",
    setup(beavory) {
      beavory.hook(streamHooks.started, async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        aborted = session.abort({ reason: "from hook" });
        await aborted;
      });
    },
  }]);
  try {
    session = await controller.createSession();
    const thread = await session.thread.create();
    const ended = boundary(session, streamHooks.end);
    const receipt = await session.followUp("go");
    expect((await ended).payload).toMatchObject({ status: "cancelled", reason: "from hook" });
    await aborted;
    expect(await thread.getStream(receipt.streamId)).toMatchObject({ status: "cancelled" });
  } finally { blocker.release("late"); await controller.dispose(); }
});

it("sends a signal to the selected Thread", async () => {
  const blocker = blockingTool();
  const { controller, provider } = await fixture([toolCall("block"), { text: "done" }], [blocker.plugin]);
  try {
    const session = await controller.createSession();
    await expect(session.sendSignal({ content: "nowhere" })).rejects.toMatchObject({ code: "ThreadNotSelected" });
    await session.thread.create();
    const ended = boundary(session, streamHooks.end);
    await session.followUp("go");
    await blocker.running;
    await session.sendSignal({ content: "Also check the logs" });
    blocker.release("ok");
    await ended;
    expect(provider.calls[1]!.messages.at(-1)!.content).toEqual([
      { type: "text", text: expect.stringContaining("Also check the logs") },
    ]);
  } finally { blocker.release("late"); await controller.dispose(); }
});

it("discards a follow-up whose signal aborts during its admission and keeps the rest of the queue", async () => {
  const backend = createMemoryBackend();
  const getThread = backend.threads.get.bind(backend.threads);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let hold = false;
  backend.threads.get = async (...args) => {
    if (hold) { hold = false; entered.resolve(); await gate.promise; }
    return getThread(...args);
  };
  const blocker = blockingTool();
  const { controller, provider } = await fixture(
    [toolCall("block"), { text: "A done" }, { text: "C done" }],
    [blocker.plugin, { id: "held-admission", setup(beavory) { beavory.storage.register(backend); } }],
  );
  try {
    const session = await controller.createSession();
    const thread = await session.thread.create();
    const a = await session.followUp("A");
    await blocker.running;
    const abort = new AbortController();
    const b = await session.followUp("B", { signal: abort.signal });
    const c = await session.followUp("C");
    const discarded: unknown[] = [];
    session.subscribe(sessionHooks.input.discarded, (event) => { discarded.push(event.payload); });
    const ends: string[] = [];
    session.subscribe(streamHooks.end, (event) => {
      ends.push(event.streamId!);
      // The next Thread read after A ends is B's admission check.
      if (event.streamId === a.streamId) hold = true;
    });
    blocker.release("ok");
    await entered.promise;
    expect(session.followUp.count()).toBe(1);
    // B never starts: no stream.error and no failed snapshot, only its discard.
    const errors: unknown[] = [];
    const statuses: string[] = [];
    session.subscribe(streamHooks.error, (event) => { errors.push(event.payload); });
    session.subscribe(stateChanged, (event) => { statuses.push(event.payload.state.status); });
    abort.abort("changed my mind");
    gate.resolve();
    await vi.waitFor(() => expect(ends).toContain(c.streamId));
    expect(errors).toEqual([]);
    expect(statuses).not.toContain("failed");
    expect(controller.diagnostics).toEqual([]);
    expect(discarded).toEqual([{ receipt: b, cause: "cancelled" }]);
    expect(await thread.getStream(b.streamId)).toBeNull();
    expect(userTexts(provider.calls).at(-1)).toEqual({ type: "text", text: "C" });
    expect(session.state.get()).toMatchObject({ status: "completed", streamId: c.streamId });
  } finally { gate.resolve(); blocker.release("late"); await controller.dispose(); }
});

it("cancelling a running follow-up through its signal keeps the inputs queued behind it", async () => {
  const blocker = blockingTool();
  const { controller, provider } = await fixture([toolCall("block"), { text: "B done" }], [blocker.plugin]);
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const abort = new AbortController();
    const a = await session.followUp("A", { signal: abort.signal });
    await blocker.running;
    const b = await session.followUp("B");
    const discarded: unknown[] = [];
    session.subscribe(sessionHooks.input.discarded, (event) => { discarded.push(event.payload); });
    const ends: { streamId: string; status: string }[] = [];
    session.subscribe(streamHooks.end, (event) => { ends.push({ streamId: event.streamId!, status: event.payload.status }); });
    abort.abort("stop A");
    await vi.waitFor(() => expect(ends.map((end) => end.streamId)).toContain(b.streamId));
    expect(ends).toEqual([{ streamId: a.streamId, status: "cancelled" }, { streamId: b.streamId, status: "completed" }]);
    expect(discarded).toEqual([]);
    expect(userTexts(provider.calls).at(-1)).toEqual({ type: "text", text: "B" });
  } finally { blocker.release("late"); await controller.dispose(); }
});

it("session.abort while a per-call-signalled follow-up runs cancels it and discards the queue", async () => {
  const blocker = blockingTool();
  const { controller } = await fixture([toolCall("block"), { text: "unused" }], [blocker.plugin]);
  try {
    const session = await controller.createSession();
    const thread = await session.thread.create();
    const a = await session.followUp("A", { signal: new AbortController().signal });
    await blocker.running;
    const b = await session.followUp("B");
    const discarded: unknown[] = [];
    session.subscribe(sessionHooks.input.discarded, (event) => { discarded.push(event.payload); });
    await session.abort({ reason: "Esc" });
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    expect(await thread.getStream(a.streamId)).toMatchObject({ status: "cancelled", reason: "Esc" });
    expect(discarded).toEqual([{ receipt: b, cause: "cancelled" }]);
  } finally { blocker.release("late"); await controller.dispose(); }
});

it("rejects a follow-up whose signal is already aborted without queueing it", async () => {
  const { controller, provider } = await fixture();
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const queued: unknown[] = [];
    session.subscribe(sessionHooks.input.queued, (event) => { queued.push(event.payload); });
    await expect(session.followUp("late", { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "Cancelled" });
    expect(queued).toEqual([]);
    expect(session.followUp.isEmpty()).toBe(true);
    expect(session.isIdle()).toBe(true);
    expect(provider.calls).toHaveLength(0);
  } finally { await controller.dispose(); }
});

it("session.abort during a follow-up's admission cancels it and discards the queue", async () => {
  const { controller, provider } = await fixture([{ text: "first done" }, { text: "second done" }]);
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const discarded: unknown[] = [];
    session.subscribe(sessionHooks.input.discarded, (event) => { discarded.push(event.payload); });
    const errors: unknown[] = [];
    const statuses: string[] = [];
    session.subscribe(streamHooks.error, (event) => { errors.push(event.payload); });
    const first = await session.followUp("first");
    const second = await session.followUp("second");
    session.subscribe(stateChanged, (event) => { statuses.push(event.payload.state.status); });
    // The first input is still being admitted: abort lands before it starts.
    await session.abort();
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    expect(discarded).toEqual([{ receipt: first, cause: "cancelled" }, { receipt: second, cause: "cancelled" }]);
    expect(errors).toEqual([]);
    expect(statuses).not.toContain("failed");
    expect(controller.diagnostics).toEqual([]);
    expect(session.state.get()).toMatchObject({ status: "idle", streamId: null, error: null });
    expect(provider.calls).toHaveLength(0);
  } finally { await controller.dispose(); }
});

it("session.abort from a synchronous state observer before admit() returns cancels the input like an abort before admission", async () => {
  const { controller, provider } = await fixture([{ text: "never" }]);
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const discarded: unknown[] = [];
    session.subscribe(sessionHooks.input.discarded, (event) => { discarded.push(event.payload); });
    let aborting: Promise<void> | undefined;
    session.subscribe(stateChanged, (event) => {
      if (event.payload.state.status === "running") aborting ??= session.abort({ reason: "policy" });
    });
    const receipt = await session.followUp("x");
    await vi.waitFor(() => expect(aborting).toBeDefined());
    await aborting;
    // Resolved only once the cancelled input is discarded, as for an abort before admission.
    expect(discarded).toEqual([{ receipt, cause: "cancelled" }]);
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    expect(provider.calls).toHaveLength(0);
    expect(session.state.get()).toMatchObject({ status: "idle", streamId: null, error: null });
  } finally { await controller.dispose(); }
});

it("publishes a new execution as running without the previous execution's stream, usage or reason", async () => {
  const { controller } = await fixture([{ text: "A done", usage: { inputTokens: 5, outputTokens: 3 } }, { text: "B done" }]);
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const a = await session.followUp("A");
    await vi.waitFor(() => expect(session.state.get()).toMatchObject({ status: "completed", streamId: a.streamId }));
    expect(session.state.get().usage.metrics.inputTokens.knownTotal).toBe(5);
    const running: unknown[] = [];
    session.subscribe(stateChanged, (event) => {
      if (event.payload.state.status === "running") running.push(pick(event.payload.state, ["streamId", "usage", "reason"]));
    });
    const b = await session.followUp("B");
    await vi.waitFor(() => expect(session.state.get()).toMatchObject({ status: "completed", streamId: b.streamId }));
    expect(running[0]).toEqual({ streamId: b.streamId, usage: aggregateUsage([]), reason: null });
  } finally { await controller.dispose(); }
});

it("rejects null call options on followUp, resume and recover with InvalidConfiguration", async () => {
  const { controller, provider } = await fixture();
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const invalid = expect.objectContaining({ code: "InvalidConfiguration" });
    await expect(session.followUp("hi", null as never)).rejects.toEqual(invalid);
    await expect(session.resume(null as never)).rejects.toEqual(invalid);
    await expect(session.recover(null as never)).rejects.toEqual(invalid);
    expect(session.followUp.isEmpty()).toBe(true);
    expect(provider.calls).toHaveLength(0);
  } finally { await controller.dispose(); }
});

it("runs a followUp sent from the listener of a failed stream.end instead of discarding it with the failure", async () => {
  const { controller } = await fixture([{ error: new Error("429 Provider returned error") }, { text: "answer" }]);
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const discarded: unknown[] = [];
    session.subscribe(sessionHooks.input.discarded, (event) => { discarded.push(event.payload.cause); });
    const ends: string[] = [];
    let again: Promise<unknown> | undefined;
    session.subscribe(streamHooks.end, (event) => {
      ends.push(event.payload.status);
      if (event.payload.status === "failed") again = session.followUp("again");
    });
    await session.followUp("first");
    await vi.waitFor(() => expect(ends).toEqual(["failed", "completed"]));
    await again;
    expect(discarded).toEqual([]);
  } finally { await controller.dispose(); }
});

it("a queued follow-up whose admission throws synchronously reports stream.error like any failed admission and the Session goes idle", async () => {
  let allow = true;
  const gate = Promise.withResolvers<void>();
  const provider = new MockModel([{ text: "A", gate: gate.promise }, { text: "unused" }]);
  // Context is parsed again at admission: a refine that reads changing state passes at followUp and fails there.
  const contextSchema = z.object({ user: z.string() }).refine(() => allow, "access revoked");
  const controller = new Controller({ id: "sync-admission", agent: new Agent({ id: "sync-admission", model: provider, contextSchema }) });
  await controller.initialize();
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const a = await session.followUp("A", { context: { user: "u" } });
    await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
    const b = await session.followUp("B", { context: { user: "u" } });
    const errors: { streamId: string | null | undefined; code: string }[] = [];
    session.subscribe(streamHooks.error, (event) => { errors.push({ streamId: event.streamId, code: event.payload.error.code }); });
    const ends: string[] = [];
    session.subscribe(streamHooks.end, (event) => { ends.push(event.streamId!); });
    allow = false;
    gate.resolve();
    await vi.waitFor(() => expect(errors).toEqual([{ streamId: b.streamId, code: "InvalidData" }]));
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    expect(ends).toEqual([a.streamId]);
    expect(session.state.get()).toMatchObject({ status: "failed", streamId: b.streamId, error: { code: "InvalidData" } });
    expect(provider.calls).toHaveLength(1);
  } finally { gate.resolve(); await controller.dispose(); }
});

it("a follow-up aborted by the Session before admission, whose admission then throws synchronously, is reported once, as cancelled", async () => {
  let allow = true;
  const gate = Promise.withResolvers<void>();
  const provider = new MockModel([{ text: "A", gate: gate.promise }, { text: "unused" }]);
  const contextSchema = z.object({ user: z.string() }).refine(() => allow, "access revoked");
  const controller = new Controller({ id: "sync-admission-abort", agent: new Agent({ id: "sync-admission-abort", model: provider, contextSchema }) });
  await controller.initialize();
  try {
    const session = await controller.createSession();
    await session.thread.create();
    await session.followUp("A", { context: { user: "u" } });
    await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
    const b = await session.followUp("B", { context: { user: "u" } });
    const reports: string[] = [];
    session.subscribe(streamHooks.error, (event) => { if (event.streamId === b.streamId) reports.push("error"); });
    session.subscribe(sessionHooks.input.discarded, (event) => {
      if (event.payload.receipt.streamId === b.streamId) reports.push("discarded " + event.payload.cause);
    });
    let aborted: Promise<void> | undefined;
    // The Session abort wins before admission: B never started.
    session.subscribe(stateChanged, (event) => {
      if (event.payload.state.status === "running" && event.payload.state.streamId === b.streamId) aborted ??= session.abort({ reason: "stop" });
    });
    allow = false;
    gate.resolve();
    await vi.waitFor(() => expect(aborted).toBeDefined());
    await aborted;
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reports).toEqual(["discarded cancelled"]);
    expect(provider.calls).toHaveLength(1);
  } finally { gate.resolve(); await controller.dispose(); }
});

/**
 * A follow-up whose admission fails in the agent, seen by Session observers and by hooks: its Thread lookup rejects
 * asynchronously, or a plugin tool's context check throws at the start of admission.
 */
async function asyncAdmissionFailure(abortFrom: "running" | "error hook", failAt: "thread lookup" | "tool context" = "thread lookup") {
  let fail = false;
  const hooked: string[] = [];
  let session!: Awaited<ReturnType<Controller["createSession"]>>;
  let aborted: Promise<void> | undefined;
  const { controller, provider } = await fixture([{ text: "unused" }], [{
    id: "admission-reports", setup(beavory) {
      beavory.hook(streamHooks.error, () => {
        hooked.push("error");
        if (abortFrom === "error hook") aborted ??= session.abort({ reason: "stop" });
      });
      beavory.hook(sessionHooks.input.discarded, (event) => { hooked.push("discarded " + event.payload.cause); });
      if (failAt === "tool context") beavory.tools.register(createTool({
        name: "scoped", description: "scoped", inputSchema: z.object({}),
        contextSchema: z.object({}).refine(() => !fail, "access revoked"), execute: () => "unused",
      }));
    },
  }]);
  try {
    session = await controller.createSession();
    await session.thread.create();
    const observed: string[] = [];
    session.subscribe(streamHooks.error, (event) => { observed.push("error " + event.payload.error.code); });
    session.subscribe(sessionHooks.input.discarded, (event) => { observed.push("discarded " + event.payload.cause); });
    const queries = controller.queries, requireThread = queries.requireThread.bind(queries);
    queries.requireThread = async (...args: Parameters<typeof requireThread>) => {
      if (!fail || failAt !== "thread lookup") return requireThread(...args);
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw Object.assign(new Error("thread gone"), { code: "ThreadNotFound" });
    };
    if (abortFrom === "running")
      session.subscribe(stateChanged, (event) => { if (event.payload.state.status === "running") aborted ??= session.abort({ reason: "stop" }); });
    fail = true;
    await session.followUp("x", { context: {} }).catch(() => undefined);
    await vi.waitFor(() => expect(aborted).toBeDefined());
    await aborted;
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(provider.calls).toHaveLength(0);
    return { observed, hooked };
  } finally { await controller.dispose(); }
}

it("a follow-up aborted by the Session before its admission fails asynchronously is reported once, as cancelled", async () => {
  // The Session abort wins before admission, as for a synchronous failure: no stream.error, to observers or hooks.
  expect(await asyncAdmissionFailure("running")).toEqual({ observed: ["discarded cancelled"], hooked: ["discarded cancelled"] });
});

it("a follow-up aborted by the Session before a plugin tool's context check fails at admission is reported once, as cancelled", async () => {
  expect(await asyncAdmissionFailure("running", "tool context")).toEqual({ observed: ["discarded cancelled"], hooked: ["discarded cancelled"] });
});

it("a Session abort after an admission failure was reported does not report the input again as cancelled", async () => {
  // The stream.error hook saw the failure first; the abort it sends cannot also discard the input.
  expect(await asyncAdmissionFailure("error hook")).toEqual({ observed: ["error ThreadNotFound"], hooked: ["error"] });
});

it("runs thread.prepare before a Session fork exists, and a failed prepare creates no fork and leaves the Session's Thread selected", async () => {
  const seen: string[] = [];
  let reject = false;
  const { controller } = await fixture(undefined, [{
    id: "fork-prepare",
    setup(beavory) {
      beavory.hook(threadHooks.prepare, (event) => {
        seen.push(threadHooks.prepare);
        if (reject) throw new Error("refused");
        return event.payload;
      });
    },
  }]);
  try {
    const session = await controller.createSession();
    const source = await session.thread.create();
    session.subscribe(threadHooks.started, () => { seen.push(threadHooks.started); });
    seen.length = 0;
    const fork = await session.thread.fork();
    await vi.waitFor(() => expect(seen).toEqual([threadHooks.prepare, threadHooks.started]));
    expect(fork.id).not.toBe(source.id);
    expect(session.thread.getId()).toBe(source.id);
    const before = await controller.queries.listThreads();
    reject = true;
    await expect(session.thread.fork()).rejects.toThrow("refused");
    expect(session.thread.getId()).toBe(source.id);
    expect(await controller.queries.listThreads()).toEqual(before);
  } finally {
    await controller.dispose();
  }
});

it("notifies thread.started for the fork before thread.forked when a Session forks", async () => {
  const { controller } = await fixture();
  try {
    const session = await controller.createSession();
    await session.thread.create();
    const seen: string[] = [];
    session.subscribe(threadHooks.started, (event) => { seen.push(threadHooks.started + ":" + event.payload.id); });
    session.subscribe(threadHooks.forked, (event) => { seen.push(threadHooks.forked + ":" + event.payload.forkedThreadId); });
    const fork = await session.thread.fork();
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual([threadHooks.started + ":" + fork.id, threadHooks.forked + ":" + fork.id]);
  } finally {
    await controller.dispose();
  }
});

it("rejects a resume without an interrupt object with InvalidConfiguration, as recover rejects a malformed target", async () => {
  const controller = new Controller({ id: crypto.randomUUID(), agent: new Agent({ id: crypto.randomUUID(), model: new MockModel([]) }) });
  try {
    await controller.initialize();
    const session = await controller.createSession();
    for (const input of [{}, { interrupt: null, value: 1 }, { interrupt: "i", value: 1 }] as never[])
      await expect(session.resume(input), JSON.stringify(input)).rejects.toMatchObject({ code: "InvalidConfiguration", message: "resume takes { interrupt: { id }, value }" });
    await expect(session.resume(null as never)).rejects.toMatchObject({ code: "InvalidConfiguration", message: "Call options must be an object" });
  } finally { await controller.dispose(); }
});

it("keeps showing the stored execution after a refused recover, because another Session still runs it", async () => {
  const gate = Promise.withResolvers<void>();
  const model = new MockModel([{ text: "One", gate: gate.promise }]);
  const controller = new Controller({ id: "main", agent: new Agent({ id: "a", model }) });
  await controller.initialize();
  const owner = await controller.createSession(), other = await controller.createSession();
  const thread = await owner.thread.create();
  const { streamId } = await owner.followUp("Hi");
  await vi.waitFor(() => expect(model.calls).toHaveLength(1));
  await other.thread.switch(thread.id);
  expect(other.state.get()).toMatchObject({ status: "running", streamId });
  await expect(other.recover({ streamId })).rejects.toMatchObject({ code: "OwnerActive" });
  await vi.waitFor(() => expect(other.state.get()).toMatchObject({ status: "running", streamId, error: null }));
  gate.resolve();
  await controller.dispose();
});
