import { createThread } from "../src/state/thread-operations.js";
import {
  session as sessionHooks,
  thread as threadHooks,
  stream as streamHooks,
  model as modelHooks,
  diagnostic,
} from "../src/index.js";
import { expect, it } from "vitest";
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
import { fixture } from "./test-fixture.js";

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
    id: "pause", setup(tessar) {
      tessar.storage.register(backend);
      tessar.interruptions.register(pause);
      tessar.hook(streamHooks.before, (_, context) => context.suspend(pause, {}));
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
      ? session.resume({ interruptId: event.payload.interrupt.id, value: true })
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
    id: "diagnostics", setup(tessar) {
      tessar.hook(diagnostic, event => { seen.push(event.payload.error.message); });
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
    id: "gated-session", setup(tessar) { tessar.storage.register(backend); },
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
        setup(tessar) {
          tessar.hook(sessionHooks.closed, () => { throw Error("close observer failed"); });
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
        setup(tessar) {
          tessar.hook(sessionHooks.created, (_event, ctx) => {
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
    await a.model.switch("scripted/second");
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
        setup(tessar) {
          tessar.interruptions.register(question);
          tessar.hook(streamHooks.before, (_e, context) =>
            ++asks === 1 ? context.suspend(question, {}) : ToolDecision.allow(),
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
        interruptId: event.payload.interrupt.id,
        value: "wrong",
      }),
    ).rejects.toMatchObject({ code: "InvalidResumeResponse" });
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
      interruptId: event.payload.interrupt.id,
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
        setup(tessar) {
          tessar.storage.register(backend);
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
  const failing = [{ gate: gate.promise, error: new Error("provider failed") }];
  expect(await discardCause(failing, async () => gate.resolve())).toBe("failed");
  const held = Promise.withResolvers<void>();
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
  held.resolve();
});
it("ends an in-flight tool call on explicit abort and keeps the same thread available", async () => {
  const running = Promise.withResolvers<string>();
  const toolReturn = Promise.withResolvers<string>();
  let calls = 0;
  let reconciliations = 0;
  const { controller, provider } = await fixture([
    { response: { message: MessageCodec.encode(new AssistantMessage([
      { type: "tool-call", name: "write", toolCallId: "write-1", arguments: {} },
    ])) } },
    { text: "next answer" },
  ], [{
    id: "cancel-write",
    setup(tessar) {
      tessar.tools.register(createTool({
        name: "write", description: "Write a file", inputSchema: z.object({}),
        async execute(_, context) {
          calls++;
          running.resolve(context.streamId);
          return toolReturn.promise;
        },
        recovery: {
          idempotencyKey: (_, context) => context.toolExecutionId,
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
      await session.abort("Esc");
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
        setup(tessar) {
          tessar.interruptions.register(question);
          tessar.hook(streamHooks.before, (_e, ctx) =>
            ctx.suspend(question, {}),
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
      interruptId: event.payload.interrupt.id,
      value: {},
    });
    expect(receipt.streamId).toBe(event.streamId);
    await done;
    if (false) {
      const sessionId: string = next.id;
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
