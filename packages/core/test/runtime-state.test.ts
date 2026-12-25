import { start, delta as partDelta, end } from "./part-fixture.js";
import { text as textEvents } from "../src/events/type.js";
import { expect, it } from "vitest";
import {
  Agent,
  AssistantMessage,
  HumanMessage,
  MessageCodec,
  createTool,
  stream,
} from "../src/index.js";
import { StateView, type RuntimeState } from "../src/runtime-state.js";
import { EventEnvelope } from "../src/events/definition.js";
import { MockModel } from "../src/testing/mock-model.js";
import { fixture } from "./test-fixture.js";
import { z } from "zod";

const text = (state: RuntimeState) =>
  state.messages.flatMap((message) =>
    message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text),
  );

it("publishes immutable incremental snapshots from a standalone stream", async () => {
  const model = new MockModel([
    {
      chunks: [
        start("answer", "reason", "reasoning"),
        partDelta("answer", "Think", "reason", "reasoning"),
        start("answer", "text", "text", 1),
        partDelta("answer", "Hel", "text", "text", 1),
        partDelta("answer", "lo", "text", "text", 1),
        end("answer", "Think", "reason", "reasoning"),
        end("answer", "Hello", "text", "text", 1),
      ],
      response: {
        message: MessageCodec.encode(
          new AssistantMessage(
            [
              { type: "reasoning", text: "Think" },
              { type: "text", text: "Hello" },
            ],
            { id: "answer" },
          ),
        ),
      },
    },
  ]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  const snapshots: RuntimeState[] = [];
  for await (const event of agent.stream("Hi")) {
    if (event.type === "state.changed") snapshots.push(event.payload.state);
  }
  expect(snapshots.length).toBeGreaterThan(0);
  const partial = snapshots.find((state) => text(state).includes("Hel"))!;
  expect(partial).toBeDefined();
  expect(Object.isFrozen(partial.messages)).toBe(true);
  expect(text(partial)).toContain("Hel");
  const next = snapshots.find((state) => text(state).includes("Hello"))!;
  expect(next.messages[0]).toBe(partial.messages[0]);
  const waiting = snapshots.filter(state => state.status === "running" && !state.currentMessage && state.messages.length === 1);
  expect(waiting.length).toBeGreaterThan(1);
  for (const state of waiting) expect(state.messages).toBe(waiting[0]!.messages);
  expect(text(snapshots.at(-1)!)).toEqual(["Hi", "Hello"]);
  expect(snapshots.at(-1)!.status).toBe("completed");
  expect(snapshots.at(-1)!.currentMessage).toBeNull();
});

it("reuses frozen history when only queue state changes", () => {
  const view = new StateView();
  const first = view.update({ messages: [MessageCodec.encode(new HumanMessage("previous"))] });
  const next = view.update({ queuedInputs: 1 });
  expect(next.messages).toBe(first.messages);
  expect(first.queuedInputs).toBe(0);
  expect(next.queuedInputs).toBe(1);
  expect(Object.isFrozen(next)).toBe(true);
});

it("detaches caller-owned frozen arrays and their mutable message content", () => {
  const content = [{ type: "text" as const, text: "original" }];
  const messages = Object.freeze([{ schemaVersion: 1 as const, id: "source", role: "user" as const, content }]);
  const view = new StateView();
  const first = view.update({ messages });
  content[0]!.text = "changed";
  const next = view.update({ messages });
  expect(text(first)).toEqual(["original"]);
  expect(text(next)).toEqual(["changed"]);
  expect(Object.isFrozen(first.messages[0]!.content[0])).toBe(true);
});

it("keeps opaque cloned array properties isolated between snapshots", () => {
  const values = Object.assign([], { extra: new Date(0) });
  const messages = [{
    schemaVersion: 1 as const, id: "opaque", role: "user" as const,
    content: [{ type: "text" as const, text: "original" }], metadata: { values },
  }];
  const view = new StateView();
  const first = view.update({ messages });
  const next = view.update({ queuedInputs: 1 });
  const opaque = (state: RuntimeState) => (state.messages[0]!.metadata!.values as unknown as { extra: Date }).extra;
  opaque(first).setTime(1000);
  expect(opaque(next).getTime()).toBe(0);
});

it("creates and selects a scoped Thread and keeps a Session snapshot across queued turns", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { controller, provider } = await fixture([
    { text: "one", gate },
    { text: "two" },
  ]);
  try {
    expect(controller.isReady()).toBe(true);
    const session = await controller.createSession({
      threadId: "quick-thread",
      scope: { user: "a" },
    });
    expect(session.thread.getId()).toBe("quick-thread");
    expect((await session.thread.get("quick-thread"))!.scope()).toEqual({
      user: "a",
    });
    expect(session.state.get()).toMatchObject({
      status: "idle",
      queuedInputs: 0,
    });
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let completed = 0;
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "state.changed") {
        expect(event.payload.state).toBe(session.state.get());
      }
      if (event.type === stream.end && ++completed === 2) finish();
    });
    await session.followUp("first");
    await expect.poll(() => provider.calls.length).toBe(1);
    expect(session.isIdle()).toBe(false);
    await session.followUp("second");
    expect(session.followUp.count()).toBe(1);
    expect(session.followUp.isEmpty()).toBe(false);
    expect(session.state.get().queuedInputs).toBe(1);
    release();
    await done;
    await expect.poll(() => session.isIdle()).toBe(true);
    expect(text(session.state.get())).toEqual([
      "first",
      "one",
      "second",
      "two",
    ]);
    expect(session.followUp.isEmpty()).toBe(true);
    const stored = await controller.getSession(session.id);
    expect(text(stored!.state.get())).toEqual([
      "first",
      "one",
      "second",
      "two",
    ]);
    unsubscribe();
    await session.dispose();
    expect(session.isDisposed()).toBe(true);
    await expect(
      controller.createSession({ threadId: "quick-thread" }),
    ).rejects.toMatchObject({ code: "RegistrationConflict" });
  } finally {
    release();
    await controller.dispose();
  }
  expect(controller.isReady()).toBe(false);
});

it("projects tool progress and committed output without requiring a Session", async () => {
  const tool = createTool({
    progressSchema: z.json(),
    name: "search",
    description: "Search",
    inputSchema: z.object({}),
    execute: async (_input, context) => {
      context.progress({ found: 1 });
      return "result";
    },
  });
  const model = new MockModel([
    {
      response: {
        message: MessageCodec.encode(
          new AssistantMessage([
            {
              type: "tool-call",
              toolCallId: "call",
              toolName: "search",
              arguments: {},
            },
          ]),
        ),
      },
    },
    { text: "done" },
  ]);
  const agent = new Agent({
    id: crypto.randomUUID(),
    model,
    tools: { search: tool },
  });
  const states: RuntimeState[] = [];
  for await (const event of agent.stream(new HumanMessage("search")))
    if (event.type === "state.changed") states.push(event.payload.state);
  expect(
    states.some((state) =>
      state.tools.some(
        (tool) =>
          tool.progress &&
          typeof tool.progress === "object" &&
          "found" in tool.progress &&
          tool.progress.found === 1,
      ),
    ),
  ).toBe(true);
  expect(states.at(-1)!.tools[0]).toMatchObject({
    toolCallId: "call",
    toolName: "search",
    status: "succeeded",
  });
  expect(text(states.at(-1)!)).toEqual(["search", "result", "done"]);
});

it("commits an assistant tool-call part with the same toolName field as the streaming part", async () => {
  const tool = createTool({ name: "search", description: "Search", inputSchema: z.object({}), execute: async () => "result" });
  const model = new MockModel([
    { response: { message: { schemaVersion: 1, id: "call-message", role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "search", arguments: {} }] } as never } },
    { text: "done" },
  ]);
  const agent = new Agent({ id: crypto.randomUUID(), model, tools: { search: tool } });
  let last: RuntimeState | undefined;
  for await (const event of agent.stream(new HumanMessage("search")))
    if (event.type === "state.changed") last = event.payload.state;
  const call = last!.messages.find((message) => message.role === "assistant")!.content[0];
  expect(call).toEqual({ type: "tool-call", toolCallId: "call", toolName: "search", arguments: {} });
});

it("isolates simultaneous streams and replaces state when selecting another Thread", async () => {
  const model = new MockModel([{ text: "A" }, { text: "B" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  const executions = [agent.stream("one"), agent.stream("two")];
  const results = await Promise.all(
    executions.map(async (execution) => {
      let state: RuntimeState | undefined;
      for await (const event of execution)
        if (event.type === "state.changed") {
          expect(event.streamId).toBe(execution.id);
          state = event.payload.state;
        }
      return text(state!);
    }),
  );
  // Either stream may reach the model first: each must show the answer its own call got.
  const answer = (input: string) => ["A", "B"][model.calls.findIndex((call) => JSON.stringify(call.messages).includes(`"${input}"`))];
  expect(results).toEqual([
    ["one", answer("one")],
    ["two", answer("two")],
  ]);
  const { controller } = await fixture();
  try {
    const session = await controller.createSession();
    const first = await session.thread.create({
      messages: [new HumanMessage("old")],
    });
    await session.thread.create({ messages: [new HumanMessage("new")] });
    expect(text(session.state.get())).toEqual(["new"]);
    await session.thread.switch(first.id);
    expect(text(session.state.get())).toEqual(["old"]);
    await session.thread.delete();
    expect(session.state.get().messages).toEqual([]);
  } finally {
    await controller.dispose();
  }
});

it("restores suspended tools and resumes the same conversation without duplicate messages", async () => {
  const ask = createTool({
    payloadSchema: z.json(), responseSchema: z.json(),
    name: "ask",
    description: "Ask",
    inputSchema: z.object({}),
    execute: (_input, context) => context.suspend({ question: "Which?" }),
  });
  const { controller } = await fixture(
    [
      {
        response: {
          message: MessageCodec.encode(
            new AssistantMessage([
              {
                type: "tool-call",
                toolCallId: "question",
                toolName: "ask",
                arguments: {},
              },
            ]),
          ),
        },
      },
      { text: "answered" },
    ],
    [
      {
        id: "ask-tool",
        setup(beavory) {
          beavory.tools.register(ask);
        },
      },
    ],
  );
  try {
    const session = await controller.createSession({ threadId: "ask-thread" });
    let paused!: () => void;
    const suspended = new Promise<void>((resolve) => {
      paused = resolve;
    });
    session.subscribe((event) => {
      if (
        event.type === "state.changed" &&
        event.payload.state.status === "suspended"
      )
        paused();
    });
    await session.followUp("ask");
    await suspended;
    expect(session.isIdle()).toBe(true);
    expect(session.state.get().tools[0]!.status).toBe("suspended");
    const restored = await controller.getSession(session.id);
    const state = restored!.state.get();
    expect(state.status).toBe("suspended");
    expect(state.tools[0]!.status).toBe("suspended");
    expect(state.interrupt).not.toBeNull();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    restored!.subscribe(stream.end, () => finish());
    await restored!.resume({ interrupt: { id: state.interrupt!.id }, value: "yes" });
    await done;
    expect(text(restored!.state.get())).toEqual(["ask", "yes", "answered"]);
    expect(restored!.state.get().tools[0]!.status).toBe("succeeded");
  } finally {
    await controller.dispose();
  }
});

it("delivers text before the provider finishes and preserves detailed events", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let finished = false;
  const model = {
    ref: { providerId: "live", modelId: "test" },
    validate() { },
    async *stream() {
      yield start("live-answer");
      yield partDelta("live-answer", "Hel", "text", "text");
      await gate;
      finished = true;
      yield end("live-answer", "Hello");
      yield {
        type: "response" as const,
        response: {
          message: MessageCodec.encode(
            new AssistantMessage("Hello", { id: "live-answer" }),
          ),
        },
      };
    },
  };
  const agent = new Agent({ id: crypto.randomUUID(), model });
  let partial = false,
    delta = false;
  try {
    for await (const event of agent.stream("Hi")) {
      if (event.type === textEvents.delta) delta = true;
      if (
        event.type === "state.changed" &&
        text(event.payload.state).includes("Hel")
      ) {
        expect(finished).toBe(false);
        partial = true;
        release();
      }
    }
    expect(partial && delta && finished).toBe(true);
  } finally {
    release();
  }
});

it("projects prepared input and removes failed drafts before a retry", async () => {
  const { controller } = await fixture(
    [
      {
        chunks: [
          start("failed"),
          partDelta("failed", "discard", "text", "text"),
        ],
        error: Error("retry"),
      },
      { text: "recovered" },
    ],
    [
      {
        id: "retry",
        setup(beavory) {
          beavory.hook("message.prepare", (event) =>
            event.payload.role === "user"
              ? {
                ...event.payload,
                content: [{ type: "text", text: "prepared" }],
              }
              : event.payload,
          );
          beavory.hook("model.recover", () => ({ decision: "retry" }));
        },
      },
    ],
  );
  try {
    const session = await controller.createSession({
      threadId: "retry-thread",
    });
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    session.subscribe(stream.end, () => finish());
    await session.followUp("original");
    await done;
    expect(text(session.state.get())).toEqual(["prepared", "recovered"]);
    expect(session.state.get().error).toBeNull();
    expect(session.state.get()).toMatchObject({
      threadId: "retry-thread",
      streamId: expect.any(String),
    });
  } finally {
    await controller.dispose();
  }
});

it("makes state notifications available to plugins with the Session handle", async () => {
  const seen: boolean[] = [];
  const { controller } = await fixture(
    [{ text: "answer" }],
    [
      {
        id: "state-observer",
        setup(beavory) {
          beavory.hook("state.changed", (event, context) => {
            if (event.sessionId)
              seen.push(context.session?.state.get() === event.payload.state);
          });
        },
      },
    ],
  );
  try {
    const session = await controller.createSession({ threadId: "hook-thread" });
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    session.subscribe(stream.end, () => finish());
    await session.followUp("hello");
    await done;
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
  } finally {
    await controller.dispose();
  }
});

it("shares one frozen draft between currentMessage and messages without re-cloning", () => {
  const view = new StateView();
  const part = { attemptId: "a", purpose: "primary" as const, parentToolExecutionId: null };
  const consume = (chunk: ReturnType<typeof start>) => {
    const { type, ...payload } = chunk;
    return view.consume(new EventEnvelope(type, { ...payload, ...part }, {}) as never);
  };
  consume(start("answer"));
  const first = consume(partDelta("answer", "Hel"))!;
  const next = consume(partDelta("answer", "lo"))!;
  expect(next.currentMessage).toBe(next.messages.at(-1));
  expect(Object.isFrozen(next.currentMessage)).toBe(true);
  expect(text(first)).toEqual(["Hel"]);
  expect(text(next)).toEqual(["Hello"]);
  const session = new StateView();
  expect(session.update({ ...next, queuedInputs: 1 }).currentMessage).toBe(next.currentMessage);
});

it("names state tools from tool.start", () => {
  const view = new StateView();
  view.consume(new EventEnvelope("tool.start", {
    toolExecutionId: "te-1", toolCallId: "call-1", toolName: "lookup", turnId: "t-1",
    arguments: {}, startedAt: "2026-01-01T00:00:00.000Z",
  }, {}) as never);
  expect(view.get().tools[0]).toMatchObject({ id: "te-1", toolCallId: "call-1", toolName: "lookup" });
});

it("parses partial output from text deltas only when the stream has structured output", () => {
  const part = { attemptId: "a", purpose: "primary" as const, parentToolExecutionId: null };
  for (const structuredOutput of ["object", null] as const) {
    const view = new StateView();
    const consume = (chunk: ReturnType<typeof start>) => {
      const { type, ...payload } = chunk;
      return view.consume(new EventEnvelope(type, { ...payload, ...part }, {}) as never);
    };
    view.consume(new EventEnvelope("stream.started", {
      model: { providerId: "p", modelId: "m" }, checkpointId: "c", startedAt: "t", structuredOutput,
    }, {}) as never);
    consume(start("answer"));
    const first = consume(partDelta("answer", '{"a":"x'))!;
    const next = consume(partDelta("answer", 'y"}'))!;
    expect(first.output).toEqual(structuredOutput !== null ? { a: "x" } : null);
    expect(next.output).toEqual(structuredOutput !== null ? { a: "xy" } : null);
  }
});

it("drops partial output when an execution ends with stream.error, and between executions", () => {
  const part = { attemptId: "a", purpose: "primary" as const, parentToolExecutionId: null };
  const view = new StateView();
  const send = (type: string, payload: object) => view.consume(new EventEnvelope(type, payload, {}) as never);
  const stream = (structuredOutput: "object" | null, messageId: string) => {
    send("stream.started", { model: { providerId: "p", modelId: "m" }, checkpointId: "c", startedAt: "t", structuredOutput });
    for (const chunk of [start(messageId), partDelta(messageId, '{"a":"x')]) {
      const { type, ...payload } = chunk;
      send(type, { ...payload, ...part });
    }
    return view.get();
  };
  const error = { source: "beavory", name: "BeavoryError", code: "StorageUnavailable", message: "down", retryable: true };
  const failure = { error, lastKnownCheckpointId: null, persistedStatus: "running", startedAt: null, endedAt: null };

  expect(stream("object", "one").output).toEqual({ a: "x" });
  // A consumer error detaches a reader without ending the execution, so the partial stays.
  expect(send("stream.error", { ...failure, target: "consumer" })!.output).toEqual({ a: "x" });
  expect(send("stream.error", failure)!.output).toBeNull();

  expect(stream("object", "two").output).toEqual({ a: "x" });
  expect(stream(null, "three").output).toBeNull();
});
