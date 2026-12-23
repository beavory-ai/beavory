import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
  Agent,
  Controller,
  AssistantMessage,
  MessageCodec,
  defineInterruption,
  defineTool,
  errorFromInfo,
  input,
  stream as events,
  TessarError,
  type Plugin,
  type Session,
  type Stream,
  type Tool,
} from "../src/index.js";
import { MockModel } from "../src/testing/mock-model.js";
import { standaloneFor } from "../src/engine/continuation.js";
import { createMemoryBackend } from "../src/state/memory-backend.js";

it("an abort issued before admission cancels the execution once it is admitted, with or without a Controller", async () => {
  const agent = new Agent({ id: randomUUID(), model: new MockModel([{ text: "done" }]) });
  const controller = new Controller({ id: randomUUID(), agent });
  const standalone = new Agent({ id: randomUUID(), model: new MockModel([{ text: "done" }]) });
  try {
    await controller.initialize();
    for (const target of [agent, standalone]) {
      const result = target.generate("work", { id: "early-" + target.id });
      // Registered but not admitted: the abort waits for the admission, then cancels.
      await expect(target.abort("early-" + target.id, { reason: "too early" })).resolves.toBeUndefined();
      expect(await result).toMatchObject({ status: "cancelled", reason: "too early" });
    }
  } finally { await controller.dispose(); }
});

it("an abort before an admission that fails resolves without error", async () => {
  const agent = new Agent({ id: randomUUID(), model: new MockModel([{ text: "done" }]) });
  const controller = new Controller({
    id: randomUUID(), agent, plugins: [{
      id: "refuse",
      setup(plugin) { plugin.hook(input.prepare, async () => { throw new Error("refused"); }); },
    }]
  });
  try {
    await controller.initialize();
    const result = agent.generate("work", { id: "refused" });
    const aborting = agent.abort("refused");
    await expect(result).rejects.toThrow("refused");
    await expect(aborting).resolves.toBeUndefined();
  } finally { await controller.dispose(); }
});

it("an abort before admission from input.prepare does not block the hook and lands once admitted", async () => {
  const agent = new Agent({ id: randomUUID(), model: new MockModel([{ text: "done" }]) });
  let early: unknown;
  const controller = new Controller({
    id: randomUUID(), agent, plugins: [{
      id: "early-abort",
      setup(plugin) {
        plugin.hook(input.prepare, async event => {
          early = await Promise.race([agent.abort(event.streamId!, { reason: "from the hook" }).then(() => "accepted"), delay(250, "pending")]);
          return event.payload;
        });
      },
    }]
  });
  try {
    await controller.initialize();
    const result = await agent.generate("work");
    expect(early).toBe("accepted");
    expect(result).toMatchObject({ status: "cancelled", reason: "from the hook" });
  } finally { await controller.dispose(); }
});

/** A Controller whose stream.error handler, once armed, runs `onError` for the failed stream. */
async function failingAdmission(onError: (streamId: string, agent: Agent) => Promise<void>, tools: Tool[] = []) {
  const agent = new Agent({ id: randomUUID(), model: new MockModel([{ text: "a" }, { text: "b" }]) });
  const state = { armed: false };
  const controller = new Controller({
    id: randomUUID(), agent, plugins: [{
      id: "on-error",
      setup(plugin) {
        for (const tool of tools) plugin.tools.register(tool);
        plugin.hook(events.error, async event => { if (state.armed) await onError(event.streamId!, agent); });
      },
    }]
  });
  await controller.initialize();
  return { agent, controller, state };
}

it("a stream.error handler awaiting abort of its own stream does not block a run that failed before its frame", async () => {
  const { agent, controller, state } = await failingAdmission(async (streamId, agent) => { await agent.abort(streamId).catch(() => undefined); });
  try {
    await agent.generate("one", { id: "reused" });
    state.armed = true;
    // The stored stream id fails registration inside execute(), before any frame exists.
    await expect(Promise.race([agent.generate("two", { id: "reused" }), delay(2000).then(() => "hung")]))
      .rejects.toMatchObject({ code: "RegistrationConflict" });
  } finally { await controller.dispose(); }
});

it("a stream.error handler awaiting abort does not block a run that failed before entering execute", async () => {
  const strict = defineTool({ name: "strict", description: "Needs context", inputSchema: z.object({}), responseSchema: z.string(), contextSchema: z.object({ n: z.number() }), execute: () => "ok" });
  const { agent, controller, state } = await failingAdmission(async (streamId, agent) => { await agent.abort(streamId).catch(() => undefined); }, [strict]);
  try {
    state.armed = true;
    // The plugin tool's context check fails in admit(), before execute().
    await expect(Promise.race([agent.generate("work", { id: "unchecked" }), delay(2000).then(() => "hung")]))
      .rejects.toMatchObject({ code: "InvalidData" });
  } finally { await controller.dispose(); }
});

it("an abort from outside a hook resolves while a run that failed before its frame is still in its stream.error hooks", async () => {
  const gate = Promise.withResolvers<void>();
  const { agent, controller, state } = await failingAdmission(() => gate.promise);
  try {
    await agent.generate("one", { id: "reused" });
    state.armed = true;
    const failed = agent.generate("two", { id: "reused" });
    const aborting = agent.abort("reused");
    expect(await Promise.race([aborting.then(() => "resolved"), delay(250, "pending")])).toBe("resolved");
    gate.resolve();
    await expect(failed).rejects.toMatchObject({ code: "RegistrationConflict" });
  } finally { gate.resolve(); await controller.dispose(); }
});

/** A Controller whose stream.error handler, once armed, awaits `session.abort()` of the Session it was given. */
async function failingSessionAdmission(tools: Tool[] = [], plugins: Plugin[] = []) {
  const agent = new Agent({ id: randomUUID(), model: new MockModel([{ text: "a" }]) });
  const state: { session?: Session; aborted?: string } = {};
  const controller = new Controller({
    id: randomUUID(), agent, plugins: [...plugins, {
      id: "session-abort",
      setup(plugin) {
        for (const tool of tools) plugin.tools.register(tool);
        plugin.hook(events.error, async () => {
          if (!state.session) return;
          state.aborted = "pending";
          await state.session.abort().then(() => { state.aborted = "resolved"; }, (error) => { state.aborted = "rejected " + error.code; });
        });
      },
    }]
  });
  await controller.initialize();
  const session = await controller.createSession();
  await session.thread.create();
  state.session = session;
  return { controller, session, state };
}

it("a stream.error handler awaiting session.abort does not block a Session input that failed before entering execute", async () => {
  const strict = defineTool({ name: "strict", description: "Needs context", inputSchema: z.object({}), responseSchema: z.string(), contextSchema: z.object({ n: z.number() }), execute: () => "ok" });
  const { controller, session, state } = await failingSessionAdmission([strict]);
  try {
    // The plugin tool's context check fails in admit(), before execute().
    await session.followUp("work");
    await vi.waitFor(() => expect(state.aborted).toBe("resolved"), { timeout: 2000 });
    await vi.waitFor(() => expect(session.isIdle()).toBe(true), { timeout: 2000 });
  } finally { await controller.dispose(); }
});

it("a stream.error handler awaiting session.abort does not block a Session input that failed before its frame", async () => {
  const backend = createMemoryBackend();
  const acquire = backend.ownership.acquire.bind(backend.ownership);
  let refuse = false;
  // The Thread lease is refused inside execute(), before any frame exists.
  backend.ownership.acquire = async (...args) => {
    if (refuse) throw new TessarError("LeaseConflict", "Thread lease is held elsewhere");
    return acquire(...args);
  };
  const { controller, session, state } = await failingSessionAdmission([], [{ id: "refused-lease", setup(plugin) { plugin.storage.register(backend); } }]);
  try {
    refuse = true;
    await session.followUp("work");
    await vi.waitFor(() => expect(state.aborted).toBe("resolved"), { timeout: 2000 });
    await vi.waitFor(() => expect(session.isIdle()).toBe(true), { timeout: 2000 });
  } finally { await controller.dispose(); }
});

async function collect(stream: Stream) {
  const result = [];
  for await (const event of stream) {
    if (event.type === events.error) throw errorFromInfo(event.payload.error);
    result.push(event);
  }
  return result;
}
function fixture() {
  let calls = 0;
  const ask = defineTool({
    payloadSchema: z.json(),
    name: "ask",
    description: "Ask",
    inputSchema: z.object({}),
    responseSchema: z.string(),
    execute: (_input, context) => {
      calls++;
      return context.suspend({ question: "Choose" });
    },
  });
  const model = new MockModel([
    {
      response: {
        message: MessageCodec.encode(
          new AssistantMessage([
            {
              type: "tool-call",
              toolName: "ask",
              toolCallId: "call",
              arguments: {},
            },
          ]),
        ),
      },
    },
    { text: "done" },
  ]);
  // These tests read untyped events (StreamEvent), so they resume through the untyped Agent.
  const agent: Agent = new Agent({ id: randomUUID(), model, tools: { ask } });
  return { agent, model, calls: () => calls };
}

it("resumes standalone after an invalid answer without replaying execute", async () => {
  const { agent, model, calls } = fixture();
  try {
    const first = await agent.generate("ask");
    expect(first.status).toBe("suspended");
    const interrupt = first.interrupt!;
    await expect(
      collect(agent.stream({ resume: { interrupt, value: false } })),
    ).rejects.toMatchObject({ code: "InvalidData" });
    const next = agent.stream({ resume: { interrupt, value: "chosen" } });
    expect(
      (await collect(next)).find((e) => e.type === events.end)!.payload.status,
    ).toBe("completed");
    expect(next.id).toBe(first.streamId);
    expect(calls()).toBe(1);
    expect(
      model.calls[1]!.messages.find((m) => m.role === "tool")!.content,
    ).toEqual([{ type: "text", text: "chosen" }]);
  } finally {
    await agent.shutdown();
  }
});

it("accepts resume from the suspended event while the old attachment is closing", async () => {
  const { agent } = fixture();
  try {
    const first = agent.stream("ask");
    let continuation!: Promise<Awaited<ReturnType<typeof collect>>>;
    for await (const event of first)
      if (event.type === events.suspended) {
        continuation = collect(
          agent.stream({ resume: { interrupt: event.payload.interrupt!, value: "answer" } }),
        );
      }
    expect(
      (await continuation).find((e) => e.type === events.end)!.payload.status,
    ).toBe("completed");
  } finally {
    await agent.shutdown();
  }
});

it("cancels a waiting standalone execution through its suspended handle", async () => {
  const { agent } = fixture();
  try {
    const first = agent.stream("ask");
    const pending = (await collect(first)).find(
      (e) => e.type === events.suspended,
    )!.payload.interrupt!;
    first.abort("no answer");
    await expect(
      collect(
        agent.stream({ resume: { interrupt: pending, value: "late" } }),
      ),
    ).rejects.toThrow();
  } finally {
    await agent.shutdown();
  }
});

it("preserves the per-call model and options across standalone resume", async () => {
  const { agent, model } = fixture();
  try {
    const first = await agent.generate("ask", {
      model: "alternate",
      modelOptions: { temperature: 0.25 },
    });
    await collect(
      agent.stream({ resume: { interrupt: first.interrupt!, value: "answer" } }),
    );
    expect(model.calls.map((r) => r.model.modelId)).toEqual([
      "alternate",
      "alternate",
    ]);
    expect(model.calls.map((r) => r.options)).toEqual([
      { temperature: 0.25 },
      { temperature: 0.25 },
    ]);
  } finally {
    await agent.shutdown();
  }
});

it("cancels waiting work when its original external signal is aborted", async () => {
  const { agent } = fixture();
  try {
    const control = new AbortController();
    const first = agent.stream("ask", { signal: control.signal });
    const pending = (await collect(first)).find(
      (e) => e.type === events.suspended,
    )!.payload.interrupt!;
    control.abort("leave page");
    await expect(
      Promise.resolve().then(() =>
        collect(
          agent.stream({ resume: { interrupt: pending, value: "late" } }),
        ),
      ),
    ).rejects.toThrow();
  } finally {
    await agent.shutdown();
  }
});

it("consumes competing standalone responses once and ignores stale abort handles", async () => {
  const { agent, calls } = fixture();
  try {
    const first = agent.stream("ask");
    const pending = (await collect(first)).find(
      (e) => e.type === events.suspended,
    )!.payload.interrupt!;
    const answer = { resume: { interrupt: pending, value: "answer" } };
    const one = (async () => {
      for await (const event of agent.stream(answer)) {
        if (event.type === events.resumed) first.abort("stale handle");
        if (event.type === events.error)
          throw errorFromInfo(event.payload.error);
      }
    })();
    const duplicate = collect(agent.stream(answer));
    const results = await Promise.allSettled([one, duplicate]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(calls()).toBe(1);
  } finally {
    await agent.shutdown();
  }
});

it("isolates simultaneous standalone questions and releases retained runtimes on completion and shutdown", async () => {
  const ask = defineTool({
    payloadSchema: z.json(), responseSchema: z.json(),
    name: "ask",
    description: "Ask",
    inputSchema: z.object({}),
    execute: (_input, context) => context.suspend("Choose"),
  });
  const question = () => ({
    response: {
      message: MessageCodec.encode(
        new AssistantMessage([
          {
            type: "tool-call",
            toolName: "ask",
            toolCallId: randomUUID(),
            arguments: {},
          },
        ]),
      ),
    },
  });
  const model = new MockModel([
    question(),
    question(),
    { text: "done" },
  ]);
  const agent: Agent = new Agent({ id: randomUUID(), model, tools: { ask } });
  const [one, two] = await Promise.all([
    agent.generate("one"),
    agent.generate("two"),
  ]);
  expect(standaloneFor(agent, one.threadId)).toBeDefined();
  expect(standaloneFor(agent, two.threadId)).toBeDefined();
  await collect(
    agent.stream({ resume: { interrupt: one.interrupt!, value: "first" } }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  expect(standaloneFor(agent, one.threadId)).toBeUndefined();
  expect(standaloneFor(agent, two.threadId)).toBeDefined();
  await agent.shutdown();
  expect(standaloneFor(agent, two.threadId)).toBeUndefined();
});

it("settles standalone retention when admission throws synchronously", async () => {
  const { agent } = fixture();
  expect(() =>
    agent.stream("invalid", { limits: { maxToolCalls: 0 } }),
  ).toThrow();
  let timer: ReturnType<typeof setTimeout>;
  try {
    expect(
      await Promise.race([
        agent.shutdown().then(() => "closed"),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve("pending"), 250);
        }),
      ]),
    ).toBe("closed");
  } finally {
    clearTimeout(timer!);
  }
});

it.each(["handle", "signal"])(
  "keeps the waiting %s cancellable after an invalid response",
  async (method) => {
    const { agent } = fixture();
    try {
      const control = new AbortController();
      const first = agent.stream("ask", { signal: control.signal });
      const question = (await collect(first)).find(
        (e) => e.type === events.suspended,
      )!.payload.interrupt!;
      await expect(
        collect(agent.stream({ resume: { interrupt: question, value: false } })),
      ).rejects.toMatchObject({ code: "InvalidData" });
      if (method === "handle") first.abort("leave");
      else control.abort("leave");
      await expect(
        Promise.resolve().then(() =>
          collect(agent.stream({ resume: { interrupt: question, value: "late" } })),
        ),
      ).rejects.toThrow();
    } finally {
      await agent.shutdown();
    }
  },
);

it.each([
  ["handle", "after"],
  ["signal", "after"],
  ["handle", "while"],
  ["signal", "while"],
] as const)(
  "keeps the waiting Controller %s cancellable %s an invalid response is rejected",
  async (method, timing) => {
    const { agent } = fixture();
    const controller = new Controller({ id: randomUUID(), agent });
    try {
      await controller.initialize();
      const control = new AbortController();
      const first = agent.stream("ask", { signal: control.signal });
      const question = (await collect(first)).find(
        (e) => e.type === events.suspended,
      )!.payload.interrupt!;
      const invalid = collect(
        agent.stream({ resume: { interrupt: question, value: false } }),
      );
      const leave = () => (method === "handle" ? first.abort("leave") : control.abort("leave"));
      // "while": the abort waits for the continuation's admission, which then fails.
      if (timing === "while") leave();
      await expect(invalid).rejects.toMatchObject({ code: "InvalidData" });
      if (timing === "after") leave();
      await vi.waitFor(async () =>
        expect(
          await controller.queries.getRecord("streams", first.threadId, first.id!),
        ).toMatchObject({ status: "cancelled", reason: "leave" }),
      );
    } finally {
      await controller.dispose();
    }
  },
);

it.each(["while", "after"] as const)(
  "keeps the waiting Controller handle cancellable %s a rejected recover",
  async (timing) => {
    const { agent } = fixture();
    const controller = new Controller({ id: randomUUID(), agent });
    try {
      await controller.initialize();
      const first = agent.stream("ask");
      await collect(first);
      const rejected = collect(
        agent.stream({ recover: { threadId: first.threadId, streamId: first.id! } }, { scope: { tenant: "other" } }),
      );
      if (timing === "while") first.abort("leave");
      await expect(rejected).rejects.toMatchObject({ code: "ThreadNotFound" });
      if (timing === "after") first.abort("leave");
      await vi.waitFor(async () =>
        expect(
          await controller.queries.getRecord("streams", first.threadId, first.id!),
        ).toMatchObject({ status: "cancelled", reason: "leave" }),
      );
    } finally {
      await controller.dispose();
    }
  },
);

it("cancels a Controller handle aborted while suspending once a pending invalid response is rejected", async () => {
  const { agent } = fixture();
  const controller = new Controller({ id: randomUUID(), agent });
  try {
    await controller.initialize();
    const first = agent.stream("ask");
    let invalid: Promise<unknown> | undefined;
    for await (const event of first)
      if (event.type === events.suspended) {
        invalid = collect(agent.stream({ resume: { interrupt: event.payload.interrupt!, value: false } }));
        first.abort("leave");
      }
    await expect(invalid).rejects.toThrow();
    await vi.waitFor(async () =>
      expect(
        await controller.queries.getRecord("streams", first.threadId, first.id!),
      ).toMatchObject({ status: "cancelled", reason: "leave" }),
    );
  } finally {
    await controller.dispose();
  }
});

it("releases a waiting standalone runtime after direct cancellation", async () => {
  const { agent } = fixture();
  try {
    const result = await agent.generate("ask");
    await agent.cancel(result.threadId, result.streamId);
    expect(standaloneFor(agent, result.threadId)).toBeUndefined();
  } finally {
    await agent.shutdown();
  }
});

it.each([["Esc", "Esc"], ["", "Cancelled"]])("agent.abort cancels a running tool with its reason like session.abort (%j records %j)", async (reason, recorded) => {
  const running = Promise.withResolvers<void>();
  const toolReturn = Promise.withResolvers<string>();
  const cancels: string[] = [];
  const write = defineTool({
    name: "write", description: "Write", inputSchema: z.object({}),
    async execute() { running.resolve(); return toolReturn.promise; },
    recovery: { idempotencyKey: (_, { id }) => id, async reconcile() { return { status: "unknown" }; } },
  });
  const model = new MockModel([{
    response: {
      message: MessageCodec.encode(new AssistantMessage([
        { type: "tool-call", toolName: "write", toolCallId: "write-1", arguments: {} },
      ]))
    }
  }]);
  const agent: Agent = new Agent({ id: randomUUID(), model, tools: { write } });
  const controller = new Controller({
    id: randomUUID(), agent, plugins: [{
      id: "cancel-observer",
      setup(plugin) { plugin.hook(events.cancel, event => { cancels.push(event.payload.reason); }); },
    }]
  });
  try {
    await controller.initialize();
    const stream = agent.stream("write");
    const done = collect(stream);
    await running.promise;
    await agent.abort(stream.id!, { reason });
    const end = (await done).find(event => event.type === events.end)!;
    expect(end.payload).toMatchObject({ status: "cancelled", reason: recorded });
    // An empty reason records the default, as a signal aborted with one does.
    expect(cancels).toEqual([recorded]);
    expect((await controller.queries.requireThread(stream.threadId!)).activeStreamId).toBeNull();
  } finally { toolReturn.resolve("late"); await controller.dispose(); }
});

it.each([
  ["handle", 0],
  ["signal", 0],
  ["handle", 50],
  ["signal", 50],
] as const)(
  "cancels a suspended Controller stream through its %s with the caller's reason (after %i ms)",
  async (method, wait) => {
    const { agent } = fixture();
    const controller = new Controller({ id: randomUUID(), agent });
    try {
      await controller.initialize();
      const control = new AbortController();
      const first = agent.stream("ask", { signal: control.signal });
      await collect(first);
      await delay(wait);
      if (method === "handle") first.abort("leave");
      else control.abort("leave");
      await vi.waitFor(async () => {
        expect(
          await controller.queries.getRecord("streams", first.threadId, first.id!),
        ).toMatchObject({ status: "cancelled", reason: "leave" });
      });
    } finally {
      await controller.dispose();
    }
  },
);

it.each([
  [undefined, "Cancelled"],
  ["leave", "leave"],
] as const)(
  "records %s as the reason when the signal of a waiting standalone execution aborts",
  async (reason, recorded) => {
    const { agent } = fixture();
    const cancel = vi.spyOn(agent, "cancel");
    try {
      const control = new AbortController();
      const first = agent.stream("ask", { signal: control.signal });
      await collect(first);
      control.abort(reason);
      await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
      expect(cancel.mock.calls[0]![2]).toBe(recorded);
    } finally {
      await agent.shutdown();
    }
  },
);

it("refuses stream({ resume }) for a waiting execution that a Session owns, like agent.abort", async () => {
  const { agent } = fixture();
  const controller = new Controller({ id: randomUUID(), agent });
  try {
    await controller.initialize();
    const session = await controller.createSession();
    await session.thread.create();
    const suspended = new Promise<any>((resolve) => {
      const off = session.subscribe((event) => {
        if (event.type === events.suspended) { off(); resolve(event); }
      });
    });
    await session.followUp("ask");
    const event = await suspended;
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    const answer = { interrupt: event.payload.interrupt!, value: "chosen" };
    await expect(agent.abort(event.streamId!)).rejects.toMatchObject({ code: "StreamNotFound" });
    expect(() => agent.stream({ resume: { interrupt: event.payload.interrupt!, value: "chosen" } })).toThrow(
      expect.objectContaining({ code: "StreamNotFound" }),
    );
    expect(() => agent.stream({ recover: { threadId: event.threadId!, streamId: event.streamId! } })).toThrow(
      expect.objectContaining({ code: "StreamNotFound" }),
    );
    const ended = new Promise<any>((resolve) => {
      const off = session.subscribe((next) => {
        if (next.type === events.end) { off(); resolve(next); }
      });
    });
    await session.resume(answer);
    expect((await ended).payload.status).toBe("completed");
  } finally {
    await controller.dispose();
  }
});

it.each([false, true])("reports the documented error when resuming after abort (Controller: %s)", async (controlled) => {
  const { agent } = fixture();
  const controller = controlled ? new Controller({ id: randomUUID(), agent }) : undefined;
  try {
    await controller?.initialize();
    const first = await agent.generate("ask");
    await agent.abort(first.streamId);
    const answer = { resume: { interrupt: first.interrupt!, value: "late" } };
    if (controlled)
      await expect(collect(agent.stream(answer))).rejects.toMatchObject({ code: "AlreadyResumed" });
    else expect(() => agent.stream(answer)).toThrow(expect.objectContaining({ code: "ThreadNotFound" }));
  } finally {
    await (controller ? controller.dispose() : agent.shutdown());
  }
});

/** An AbortController whose signal reports which listeners are still attached. */
function observedSignal() {
  const control = new AbortController();
  const live = new Set<unknown>();
  const signal = control.signal;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((type: string, listener: EventListener, options?: AddEventListenerOptions) => {
    live.add(listener);
    add(type, listener, options);
  }) as typeof signal.addEventListener;
  signal.removeEventListener = ((type: string, listener: EventListener, options?: EventListenerOptions) => {
    live.delete(listener);
    remove(type, listener, options);
  }) as typeof signal.removeEventListener;
  return { control, live };
}

it.each(["handle", "signal"] as const)(
  "ignores the old Controller handle's %s after the suspended stream is resumed",
  async (method) => {
    const { agent } = fixture();
    const cancels: string[] = [];
    const controller = new Controller({
      id: randomUUID(), agent, plugins: [{
        id: "cancel-observer",
        setup(plugin) { plugin.hook(events.cancel, event => { cancels.push(event.payload.reason); }); },
      }]
    });
    try {
      await controller.initialize();
      const control = new AbortController();
      const first = agent.stream("ask", { signal: control.signal });
      const question = (await collect(first)).find((e) => e.type === events.suspended)!.payload.interrupt!;
      const resumed = agent.stream({ resume: { interrupt: question, value: "chosen" } });
      const reading = collect(resumed);
      if (method === "handle") first.abort("stale");
      else control.abort("stale");
      const end = (await reading).find((e) => e.type === events.end)!;
      expect(end.payload.status).toBe("completed");
      if (method === "handle") first.abort("stale again");
      await delay(50);
      expect(cancels).toEqual([]);
      expect(
        await controller.queries.getRecord("streams", first.threadId, first.id!),
      ).toMatchObject({ status: "completed" });
    } finally {
      await controller.dispose();
    }
  },
);

it.each(["resumed", "aborted", "handle aborted", "disposed"] as const)(
  "detaches a suspended Controller handle from its signal once it is %s",
  async (path) => {
    const { agent } = fixture();
    const controller = new Controller({ id: randomUUID(), agent });
    let disposed = false;
    try {
      await controller.initialize();
      const observed = observedSignal();
      const first = agent.stream("ask", { signal: observed.control.signal });
      const question = (await collect(first)).find((e) => e.type === events.suspended)!.payload.interrupt!;
      await vi.waitFor(() => expect(observed.live.size).toBe(1));
      if (path === "resumed")
        await collect(agent.stream({ resume: { interrupt: question, value: "chosen" } }));
      else if (path === "aborted") await agent.abort(first.id!, { reason: "stop" });
      else if (path === "handle aborted") first.abort("stop");
      else {
        disposed = true;
        await controller.dispose();
      }
      await vi.waitFor(() => expect(observed.live.size).toBe(0));
    } finally {
      if (!disposed) await controller.dispose();
    }
  },
);

it.each([
  ["a valid", "chosen"],
  ["an invalid", false],
] as const)(
  "agent.abort on a suspended Controller stream waits for %s pending continuation, then cancels",
  async (_label, value) => {
    const { agent } = fixture();
    const backend = createMemoryBackend();
    const acquire = backend.ownership.acquire.bind(backend.ownership);
    const getThread = backend.threads.get.bind(backend.threads);
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let hold = false;
    const held = async () => { if (hold) { hold = false; entered.resolve(); await gate.promise; } };
    // A valid response is held once it owns the Thread lease; an invalid one fails before taking it.
    if (value === false) backend.threads.get = async (...args) => { await held(); return getThread(...args); };
    else backend.ownership.acquire = async (...args) => { const lease = await acquire(...args); await held(); return lease; };
    const controller = new Controller({
      id: randomUUID(), agent, plugins: [
        { id: "held-lease", setup(plugin) { plugin.storage.register(backend); } },
      ]
    });
    try {
      await controller.initialize();
      const first = agent.stream("ask");
      const question = (await collect(first)).find((e) => e.type === events.suspended)!.payload.interrupt!;
      hold = true;
      const continuation = collect(agent.stream({ resume: { interrupt: question, value } })).catch((error) => error);
      await entered.promise;
      const aborting = agent.abort(first.id!, { reason: "leave" });
      await delay(20);
      gate.resolve();
      await expect(aborting).resolves.toBeUndefined();
      await continuation;
      await vi.waitFor(async () =>
        expect(
          await controller.queries.getRecord("streams", first.threadId, first.id!),
        ).toMatchObject({ status: "cancelled", reason: "leave" }),
      );
    } finally {
      gate.resolve();
      await controller.dispose();
    }
  },
);

it.each(["handle", "signal"] as const)(
  "the old Controller %s cannot cancel a Session-owned execution that suspends again after the Session resumed it",
  async (method) => {
    const ask = defineTool({
      payloadSchema: z.json(),
      name: "ask", description: "Ask", inputSchema: z.object({}), responseSchema: z.string(),
      execute: (_input, context) => context.suspend({ question: "Choose" }),
    });
    const askCall = (id: string) => ({
      response: {
        message: MessageCodec.encode(new AssistantMessage([
          { type: "tool-call", toolName: "ask", toolCallId: id, arguments: {} },
        ]))
      }
    });
    const agent: Agent = new Agent({ id: randomUUID(), model: new MockModel([askCall("one"), askCall("two"), { text: "done" }]), tools: { ask } });
    const controller = new Controller({ id: randomUUID(), agent });
    try {
      await controller.initialize();
      const control = new AbortController();
      const first = agent.stream("ask", { signal: control.signal });
      const question = (await collect(first)).find((e) => e.type === events.suspended)!.payload.interrupt!;
      const session = await controller.createSession();
      await session.thread.switch(first.threadId);
      const suspended = new Promise<void>((resolve) => {
        const off = session.subscribe(events.suspended, () => { off(); resolve(); });
      });
      await session.resume({ interrupt: question, value: "chosen" });
      await suspended;
      // The Session reports idle once suspended; the execution unwinds just after.
      await vi.waitFor(() => expect((agent as unknown as { active: Map<string, unknown> }).active.size).toBe(0));
      const cancel = vi.spyOn(agent, "cancel");
      if (method === "handle") first.abort("stale");
      else control.abort("stale");
      await Promise.all(cancel.mock.results.map((result) => result.value));
      expect(cancel).not.toHaveBeenCalled();
      expect(
        await controller.queries.getRecord("streams", first.threadId, first.id!),
      ).toMatchObject({ status: "suspended" });
    } finally {
      await controller.dispose();
    }
  },
);

it("a successful recover of a suspended Controller stream takes over its handle when it suspends again", async () => {
  const { agent } = fixture();
  const controller = new Controller({ id: randomUUID(), agent });
  try {
    await controller.initialize();
    const first = agent.stream("ask");
    await collect(first);
    const recovered = agent.stream({ recover: { threadId: first.threadId, streamId: first.id! } });
    expect((await collect(recovered)).some((e) => e.type === events.suspended)).toBe(true);
    const cancel = vi.spyOn(agent, "cancel");
    first.abort("stale");
    expect(cancel).not.toHaveBeenCalled();
    recovered.abort("leave");
    await vi.waitFor(async () =>
      expect(
        await controller.queries.getRecord("streams", first.threadId, first.id!),
      ).toMatchObject({ status: "cancelled", reason: "leave" }),
    );
  } finally {
    await controller.dispose();
  }
});

it("a stream.cancel handler awaiting abort on the suspended stream it cancels does not deadlock", async () => {
  const { agent } = fixture();
  let inner: unknown = "not called";
  const controller = new Controller({
    id: randomUUID(), agent, plugins: [{
      id: "abort-in-cancel",
      setup(plugin) {
        plugin.hook(events.cancel, async (event) => {
          inner = await Promise.race([agent.abort(event.streamId!).then(() => "resolved", (error) => error), delay(1000, "pending")]);
        });
      },
    }]
  });
  try {
    await controller.initialize();
    const first = await agent.generate("ask");
    await agent.abort(first.streamId, { reason: "leave" });
    // The inner abort settles (it races the outer cancel for the Thread lease) instead of waiting for itself.
    expect(inner).not.toBe("pending");
    expect(
      await controller.queries.getRecord("streams", first.threadId, first.streamId),
    ).toMatchObject({ status: "cancelled", reason: "leave" });
  } finally {
    await controller.dispose();
  }
});

it.each([
  ["an invalid answer", { value: false }, {}, "InvalidData", true],
  ["a failed preparation", { value: "chosen" }, { scope: { tenant: "other" } }, "ThreadNotFound", false],
] as const)(
  "a stream.error handler awaiting agent.abort does not deadlock a Controller resume rejected for %s",
  async (_label, answer, options, code, knowsStream) => {
    const { agent } = fixture();
    let target = "";
    let inner: unknown = "not called";
    let errorStreamId: string | null | undefined;
    const controller = new Controller({
      id: randomUUID(), agent, plugins: [{
        id: "abort-on-error",
        setup(plugin) {
          plugin.hook(events.error, async (event) => {
            if (!target) return;
            errorStreamId = event.streamId;
            inner = await Promise.race([agent.abort(target, { reason: "leave" }).then(() => "resolved", (error) => error), delay(2000, "pending")]);
          });
        },
      }]
    });
    try {
      await controller.initialize();
      const first = await agent.generate("ask");
      target = first.streamId;
      const rejected = await Promise.race([
        agent.generate({ resume: { interrupt: first.interrupt!, ...answer } }, options).catch((error) => error),
        delay(3000, "pending"),
      ]);
      expect(rejected).toMatchObject({ code });
      expect(inner).toBe("resolved");
      // Once the interrupt is read, the rejected resume's stream.error names the stream it targeted.
      expect(errorStreamId).toBe(knowsStream ? first.streamId : null);
      expect(
        await controller.queries.getRecord("streams", first.threadId, first.streamId),
      ).toMatchObject({ status: "cancelled", reason: "leave" });
    } finally {
      await controller.dispose();
    }
  },
);

it("an interruption whose resolve throws fails InvalidData and keeps the thrown error as its cause", async () => {
  const question = defineInterruption({
    id: "boom", version: 1, responseSchema: z.unknown(),
    resolve: () => { throw new Error("boom"); },
  });
  // The plugin's interruption has no InterruptionMap entry, so the resume goes through the untyped Agent.
  const agent: Agent = new Agent({ id: randomUUID(), model: new MockModel([{ text: "done" }]) });
  const controller = new Controller({
    id: randomUUID(), agent, plugins: [{
      id: "boom",
      setup(plugin) {
        plugin.interruptions.register(question);
        plugin.hook(events.before, (_event, context) => context.suspend(question));
      },
    }]
  });
  try {
    await controller.initialize();
    const first = await agent.generate("ask");
    expect(first.status).toBe("suspended");
    const error = await agent.generate({ resume: { interrupt: first.interrupt!, value: {} } }).catch((caught) => caught);
    expect(error).toMatchObject({ code: "InvalidData", details: { target: "response", issues: ["resolve rejected the response"] } });
    expect(error.cause).toMatchObject({ message: "boom" });
  } finally {
    await controller.dispose();
  }
});
