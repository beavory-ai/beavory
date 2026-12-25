import { getThread } from "../src/state/thread-operations.js";
import { randomUUID } from "node:crypto";
import { stream as streamHooks, model as modelHooks } from "../src/index.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  Agent,
  Controller,
  AssistantMessage,
  HumanMessage,
  MessageCodec,
  createTool,
  defineInterruption,
  type Plugin,
  type ModelAdapter,
  type ModelRequest,
  type ModelChunk,
  type ModelRef,
  type StreamEvent,
} from "../src/index.js";
import { MockModel, type MockModelScript } from "../src/testing/mock-model.js";
import { standaloneFor } from "../src/engine/continuation.js";
import type { CommitBatch } from "../src/state/storage-ports.js";

/** Every batch a memory backend stored in the running test: a standalone Agent opens its own. */
const stored = vi.hoisted((): CommitBatch[] => []);
vi.mock("../src/state/memory-backend.js", async (original) => {
  const module = await original<typeof import("../src/state/memory-backend.js")>();
  return {
    ...module,
    createMemoryBackend: (...args: Parameters<typeof module.createMemoryBackend>) => {
      const backend = module.createMemoryBackend(...args), commit = backend.commits.commit;
      backend.commits.commit = async (batch, lease) => {
        const receipt = await commit(batch, lease);
        stored.push(batch);
        return receipt;
      };
      return backend;
    },
  };
});
beforeEach(() => { stored.length = 0; });

class EchoModel implements ModelAdapter {
  readonly calls: ModelRequest[];
  constructor(
    readonly ref: ModelRef = { providerId: "echo", modelId: "first" },
    readonly options = {
      reasoning: { effort: "high", summary: "auto" },
      max_output_tokens: 8192,
    },
    calls: ModelRequest[] = [],
  ) {
    this.calls = calls;
  }
  withModel(modelId: string) {
    return new EchoModel({ ...this.ref, modelId }, this.options, this.calls);
  }
  validate() { }
  async *stream(request: ModelRequest): AsyncIterable<ModelChunk> {
    this.calls.push(structuredClone(request));
    await Promise.resolve();
    yield {
      type: "response",
      response: {
        message: MessageCodec.encode(
          new AssistantMessage(request.model.modelId),
        ),
      },
    };
  }
}

it("requires a default model at construction", () => {
  expect(() => new Agent({ id: "missing" } as any)).toThrowError(
    expect.objectContaining({ code: "MissingModel" }),
  );
});

it("generates and streams standalone with fresh message context each time", async () => {
  const model = new EchoModel(),
    agent = new Agent({ id: randomUUID(), model });
  const result = await agent.generate("hello");
  expect(result.messages[0]!.content[0]).toMatchObject({ text: "first" });
  const events = [];
  for await (const event of agent.stream(new HumanMessage("again")))
    events.push(event);
  expect(events.filter((event) => event.type === streamHooks.end)).toHaveLength(
    1,
  );
  expect(model.calls.map((call) => call.messages.length)).toEqual([1, 1]);
  expect(events.every((event) => event.controllerId === undefined)).toBe(true);
});

it("isolates concurrent shallow overrides and keeps the default model and options", async () => {
  const model = new EchoModel(),
    agent = new Agent({ id: randomUUID(), model });
  await Promise.all([
    agent.generate("a", {
      model: "second",
      modelOptions: { reasoning: { effort: "low" } },
    }),
    agent.generate([new HumanMessage("b")], {
      model: "third",
      modelOptions: { max_output_tokens: 1024 },
    }),
  ]);
  await agent.generate("default");
  expect(model.calls.map((call) => call.model.modelId).sort()).toEqual([
    "first",
    "second",
    "third",
  ]);
  expect(
    model.calls.find((call) => call.model.modelId === "second")!.options,
  ).toEqual({ reasoning: { effort: "low" }, max_output_tokens: 8192 });
  expect(
    model.calls.find((call) => call.model.modelId === "third")!.options,
  ).toEqual({
    reasoning: { effort: "high", summary: "auto" },
    max_output_tokens: 1024,
  });
  expect(model.options.reasoning.effort).toBe("high");
});

it("runs tools and the next model step through the existing standalone loop", async () => {
  const calls: ModelRequest[] = [];
  const model: ModelAdapter = {
    ref: { providerId: "tools", modelId: "fixture" },
    validate() { },
    async *stream(request) {
      calls.push(request);
      yield {
        type: "response",
        response: {
          message: MessageCodec.encode(
            new AssistantMessage(
              calls.length === 1
                ? [
                  {
                    type: "tool-call",
                    toolCallId: "call-1",
                    toolName: "add",
                    arguments: { a: 1, b: 2 },
                  },
                ]
                : "done",
            ),
          ),
        },
      };
    },
  };
  const add = createTool({
    name: "add",
    description: "add",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: ({ a, b }) => ({ sum: a + b }),
  });
  const result = await new Agent({
    id: randomUUID(),
    model,
    tools: { add },
  }).generate("add");
  expect(result.status).toBe("completed");
  expect(calls).toHaveLength(2);
  expect(
    calls[1]!.messages.find((message) => message.role === "tool"),
  ).toMatchObject({
    toolCallId: "call-1",
    content: [{ type: "data", data: { sum: 3 } }],
  });
});

it("reports native model errors in a failed outcome and can be reused after a failed call", async () => {
  const failure = new Error("provider down");
  let calls = 0;
  const model: ModelAdapter = {
    ref: { providerId: "test", modelId: "fixture" },
    validate() { },
    async *stream() {
      if (++calls === 1) throw failure;
      yield {
        type: "response",
        response: { message: MessageCodec.encode(new AssistantMessage("ok")) },
      };
    },
  };
  const agent = new Agent({ id: randomUUID(), model });
  expect(await agent.generate("one")).toMatchObject({
    status: "failed",
    error: { source: "provider", message: "provider down" },
  });
  expect((await agent.generate("two")).status).toBe("completed");
});

it("uses default executable-model options through Controller and queued Session turns", async () => {
  const model = new EchoModel({
    providerId: "echo",
    modelId: "first",
    connectionId: "one",
  });
  const agent = new Agent({ id: randomUUID(), model }),
    controller = new Controller({ id: "host", agent });
  try {
    await controller.initialize();
    const session = await controller.createSession();
    await session.thread.create();
    const done = new Promise<void>((resolve) => {
      let count = 0;
      session.subscribe(streamHooks.end, () => {
        if (++count === 2) resolve();
      });
    });
    await session.followUp(new HumanMessage("one"));
    await session.model.switch(model.ref.providerId + "/second");
    await session.followUp(new HumanMessage("two"));
    await done;
    expect(model.calls.map((call) => call.model.modelId)).toEqual([
      "first",
      "second",
    ]);
    expect(model.calls.map((call) => call.options)).toEqual([
      model.options,
      model.options,
    ]);
    expect(
      model.calls[1]!.messages.filter((message) => message.role === "user"),
    ).toHaveLength(2);
  } finally {
    await controller.dispose();
  }
});

it("cleans up an aborted execution and leaves the Agent reusable", async () => {
  let started!: () => void;
  const entered = new Promise<void>((resolve) => (started = resolve));
  let calls = 0;
  const model: ModelAdapter = {
    ref: { providerId: "abort", modelId: "test" },
    validate() { },
    async *stream(_request, context) {
      if (++calls === 1) {
        started();
        await new Promise<void>((_resolve, reject) => {
          if (context.signal.aborted) reject(context.signal.reason);
          else
            context.signal.addEventListener(
              "abort",
              () => reject(context.signal.reason),
              { once: true },
            );
        });
      }
      yield {
        type: "response",
        response: { message: MessageCodec.encode(new AssistantMessage("ok")) },
      };
    },
  };
  const agent = new Agent({ id: randomUUID(), model });
  const stream = agent.stream("one");
  const collect = (async () => {
    const events = [];
    for await (const event of stream) events.push(event);
    return events;
  })();
  await entered;
  stream.abort("user cancelled");
  const events = await collect;
  expect(
    events.find((event) => event.type === streamHooks.end)?.payload,
  ).toMatchObject({ status: "cancelled", reason: "user cancelled" });
  expect((await agent.generate("two")).status).toBe("completed");
});

it("uses the selected provider defaults when a hook changes connection", async () => {
  const calls: ModelRequest[] = [];
  const other: ModelAdapter = {
    ref: { providerId: "other", modelId: "test" },
    options: { temperature: 0.3 },
    validate() { },
    async *stream(request) {
      calls.push(request);
      yield {
        type: "response",
        response: { message: MessageCodec.encode(new AssistantMessage("ok")) },
      };
    },
  };
  const agent = new Agent({ id: randomUUID(), model: new EchoModel() });
  const controller = new Controller({
    id: "host",
    agent,
    plugins: [
      {
        id: "other",
        setup(beavory) {
          beavory.models.register({ id: "other", create: () => other });
          beavory.hook(modelHooks.select, () => ({
            decision: "select",
            model: other.ref,
          }));
        },
      },
    ],
  });
  try {
    await controller.initialize();
    await agent.generate("hello");
    expect(calls[0]!.options).toEqual({ temperature: 0.3 });
  } finally {
    await controller.dispose();
  }
});

function pausePlugin(): Plugin {
  const question = defineInterruption({
    id: "pause",
    version: 1,
    responseSchema: z.unknown(),
    resolve: () => ({ decision: "allow" }),
  });
  return {
    id: "pause",
    setup(beavory) {
      beavory.interruptions.register(question);
      beavory.hook(streamHooks.before, (_event, context) =>
        context.suspend(question),
      );
    },
  };
}

it.each(["echo", "another"])(
  "retains a per-call %s connection across suspension and recovery",
  async (providerId) => {
    const first = new EchoModel({
      providerId: "echo",
      modelId: "first",
      connectionId: "one",
    });
    const second = new EchoModel({
      providerId,
      modelId: "second",
      connectionId: "two",
    });
    const agent = new Agent({ id: randomUUID(), model: first });
    const controller = new Controller({
      id: "host",
      agent,
      plugins: [pausePlugin()],
    });
    try {
      await controller.initialize();
      const result = await agent.generate("hello", { model: second });
      expect(result.status).toBe("suspended");
      const thread = (await getThread(controller, result.threadId))!;
      for await (const _event of thread.stream({
        recover: { streamId: result.streamId },
      })) {
      }
      for await (const _event of thread.stream({
        resume: { interruptId: result.interrupt!.id, value: {} },
      })) {
      }
      expect((await thread.getStream(result.streamId))!.status).toBe(
        "completed",
      );
      expect(second.calls).toHaveLength(1);
      expect(first.calls).toHaveLength(0);
    } finally {
      await controller.dispose();
    }
  },
);

it.each(["resume", "recover"])(
  "discards old connection options on a %s model override",
  async (command) => {
    const first = new EchoModel();
    const calls: ModelRequest[] = [];
    const other: ModelAdapter = {
      ref: { providerId: "other", modelId: "test" },
      options: { max_tokens: 100 },
      validate() { },
      async *stream(request) {
        calls.push(request);
        yield {
          type: "response",
          response: {
            message: MessageCodec.encode(new AssistantMessage("ok")),
          },
        };
      },
    };
    const agent = new Agent({ id: randomUUID(), model: first });
    const controller = new Controller({
      id: "host",
      agent,
      plugins: [
        pausePlugin(),
        {
          id: "other",
          setup(beavory) {
            beavory.models.register({ id: "other", create: () => other });
          },
        },
      ],
    });
    try {
      await controller.initialize();
      const result = await agent.generate("hello");
      const thread = (await getThread(controller, result.threadId))!;
      if (command === "recover")
        for await (const _event of thread.stream({
          recover: { streamId: result.streamId },
          model: other.ref,
        })) {
        }
      for await (const _event of thread.stream({
        resume: { interruptId: result.interrupt!.id, value: {} },
        ...(command === "resume" ? { model: other.ref } : {}),
      })) {
      }
      expect((await thread.getStream(result.streamId))!.status).toBe(
        "completed",
      );
      expect(calls[0]!.options).toEqual({ max_tokens: 100 });
    } finally {
      await controller.dispose();
    }
  },
);

it.each(["handle", "signal"] as const)(
  "cancels with the given reason when aborted through the %s while a tool runs",
  async (via) => {
    let started!: () => void;
    const entered = new Promise<void>((resolve) => (started = resolve));
    let calls = 0;
    const model: ModelAdapter = {
      ref: { providerId: "tools", modelId: "fixture" },
      validate() { },
      async *stream() {
        yield {
          type: "response",
          response: {
            message: MessageCodec.encode(
              new AssistantMessage(
                ++calls === 1
                  ? [{ type: "tool-call", toolCallId: "call-1", toolName: "wait", arguments: {} }]
                  : "ok",
              ),
            ),
          },
        };
      },
    };
    const wait = createTool({
      name: "wait",
      description: "wait",
      inputSchema: z.object({}),
      execute: (_input, { signal }) =>
        new Promise((_resolve, reject) => {
          started();
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    });
    const agent = new Agent({ id: randomUUID(), model, tools: { wait } });
    const external = new AbortController();
    const stream = agent.stream("go", via === "signal" ? { signal: external.signal } : {});
    const collect = (async () => {
      const events = [];
      for await (const event of stream) events.push(event);
      return events;
    })();
    await entered;
    if (via === "signal") external.abort("user cancelled");
    else stream.abort("user cancelled");
    const events = await collect;
    expect(events.find((event) => event.type === streamHooks.error)).toBeUndefined();
    expect(events.find((event) => event.type === streamHooks.end)?.payload).toMatchObject({
      status: "cancelled",
      reason: "user cancelled",
    });
    expect((await agent.generate("again")).status).toBe("completed");
  },
);

describe("what a standalone execution stores", () => {
  const ask = createTool({
    name: "ask",
    description: "Ask",
    inputSchema: z.object({}),
    responseSchema: z.string(),
    execute: (_input, context) => context.suspend(),
    resume: (answer) => answer,
  });
  const echo = createTool({ name: "echo", description: "Echo", inputSchema: z.object({}), execute: () => "echoed" });
  const call = (name: string): MockModelScript => ({ toolCalls: [{ name, input: {} }] });
  const DONE: MockModelScript = { text: "done" };
  const standalone = (scripts: MockModelScript[]) => {
    const model = new MockModel(scripts);
    const agent: Agent = new Agent({ id: randomUUID(), model, tools: { ask, echo } });
    return { model, agent };
  };
  async function collect(events: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
    const seen: StreamEvent[] = [];
    for await (const event of events) seen.push(event);
    return seen;
  }
  const causes = () => stored.map((batch) => batch.checkpoint.cause);
  const checkpointsOf = (events: readonly StreamEvent[]) =>
    events.flatMap((event) => event.type === "checkpoint.committed" ? [event.payload.checkpointId] : []);
  const waiting = (events: readonly StreamEvent[]) => {
    const event = events.find((value) => value.type === streamHooks.suspended);
    if (event?.type !== streamHooks.suspended) throw new Error("Not suspended");
    return { ...event.payload, answer: (value: string) => ({ resume: { interrupt: event.payload.interrupt!, value } }) };
  };
  const recordsOf = (batch: CommitBatch) =>
    batch.records.map((record) => record.kind + ("status" in record.data ? " " + record.data.status : ""));

  it.each<[string, MockModelScript[]]>([
    ["plain", [DONE]],
    ["tool", [call("echo"), DONE]],
    ["streaming", [{ reasoning: ["a", "b"], text: ["c", "d"] }]],
    ["failed", [{ error: new Error("provider down") }]],
  ])("stores nothing after the Thread's creation for a %s call", async (_name, scripts) => {
    const events = await collect(standalone(scripts).agent.stream("question"));
    expect(events.at(-2)?.type).toBe(streamHooks.end);
    expect(causes()).toEqual(["ThreadCreated"]);
    expect(checkpointsOf(events)).toEqual([]);
    // Other events name the last stored checkpoint: the one that created the Thread.
    const created = stored[0]!.checkpoint.id;
    const named = events.flatMap((event) =>
      event.type === "message.committed" || event.type === streamHooks.started ? [event.payload.checkpointId] : []);
    expect(new Set(named)).toEqual(new Set([created]));
  });

  it("stores one complete checkpoint when it suspends", async () => {
    const { agent } = standalone([call("echo"), call("ask")]);
    try {
      const events = await collect(agent.stream("question", { context: { user: "u" } }));
      expect(causes()).toEqual(["ThreadCreated", "Suspended"]);
      const [created, snapshot] = stored as [CommitBatch, CommitBatch];
      expect(snapshot.checkpoint).toMatchObject({
        revision: 2,
        parentCheckpointId: created.checkpoint.id,
        execution: {
          phase: "Suspended",
          context: { user: "u" },
          budgets: { turns: 2, modelAttempts: 2, toolCalls: 2 },
          pendingInterruptId: waiting(events).interrupt!.id,
        },
      });
      expect(snapshot.messages).toMatchObject({ keep: 0, openToolCalls: true });
      expect(snapshot.messages.append.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant"]);
      expect(recordsOf(snapshot).sort()).toEqual([
        "interrupts pending",
        "model_attempts succeeded",
        "model_attempts succeeded",
        "streams suspended",
        "tool_executions succeeded",
        "tool_executions suspended",
        "turns completed",
        "turns running",
      ]);
      expect(checkpointsOf(events)).toEqual([snapshot.checkpoint.id]);
      expect(waiting(events)).toMatchObject({
        checkpointId: snapshot.checkpoint.id,
        interrupt: { checkpointId: snapshot.checkpoint.id, revision: 2 },
      });
    } finally {
      await agent.shutdown();
    }
  });

  it("stores the answers, the next suspension and the end once it has suspended, without gaps", async () => {
    const { agent, model } = standalone([call("ask"), call("echo"), call("ask"), DONE]);
    const first = await collect(agent.stream("question"));
    const second = await collect(agent.stream(waiting(first).answer("one")));
    const last = await collect(agent.stream(waiting(second).answer("two")));
    expect(last.at(-2)).toMatchObject({ type: streamHooks.end, payload: { status: "completed" } });
    expect(causes()).toEqual(["ThreadCreated", "Suspended", "Resumed", "Suspended", "Resumed", "Terminal"]);
    expect(stored.map((batch) => batch.checkpoint.revision)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(stored.slice(1).map((batch) => batch.checkpoint.parentCheckpointId))
      .toEqual(stored.slice(0, -1).map((batch) => batch.checkpoint.id));
    expect(checkpointsOf([...first, ...second, ...last])).toEqual(stored.slice(1).map((batch) => batch.checkpoint.id));
    // Each message is stored once, by the first checkpoint after it, and the model read them all.
    const messages = stored.flatMap((batch) => batch.messages.append);
    expect(messages.map((message) => message.role))
      .toEqual(["user", "assistant", "tool", "assistant", "tool", "assistant", "tool", "assistant"]);
    expect(model.calls.at(-1)!.messages.map((message) => message.id)).toEqual(messages.slice(0, -1).map((message) => message.id));
    // The stream closes just before its runtime is released.
    await vi.waitFor(() => expect(standaloneFor(agent, waiting(first).threadId)).toBeUndefined());
  });

  it("accepts one of two answers to the same interruption", async () => {
    const { agent, model } = standalone([call("ask"), DONE]);
    const answer = waiting(await collect(agent.stream("question"))).answer("one");
    const results = await Promise.allSettled([agent.generate(answer), agent.generate(answer)]);
    expect(results).toMatchObject([
      { status: "fulfilled", value: { status: "completed" } },
      { status: "rejected", reason: { code: "Cancelled" } },
    ]);
    expect(causes()).toEqual(["ThreadCreated", "Suspended", "Resumed", "Terminal"]);
    expect(model.calls).toHaveLength(2);
  });

  it("stores the end when it is aborted while suspended", async () => {
    const { agent } = standalone([call("ask")]);
    const { threadId, streamId, answer } = waiting(await collect(agent.stream("question")));
    await agent.abort(streamId, { reason: "no" });
    expect(causes()).toEqual(["ThreadCreated", "Suspended", "Terminal"]);
    expect(recordsOf(stored.at(-1)!)).toEqual(expect.arrayContaining(["streams cancelled", "interrupts cancelled"]));
    expect(standaloneFor(agent, threadId)).toBeUndefined();
    await expect((async () => agent.generate(answer("late")))()).rejects.toMatchObject({ code: "ThreadNotFound" });
  });

  it("releases its runtime on shutdown when the cancel fails", async () => {
    const { agent } = standalone([call("ask")]);
    const { threadId } = waiting(await collect(agent.stream("question")));
    standaloneFor(agent, threadId)!.backend.threads.get = async () => { throw new Error("lost"); };
    await expect(agent.shutdown()).rejects.toThrow("lost");
    expect(standaloneFor(agent, threadId)).toBeUndefined();
  });

  it("delivers a signal sent while suspended", async () => {
    const { agent, model } = standalone([call("ask"), DONE]);
    const { threadId, streamId, answer } = waiting(await collect(agent.stream("question")));
    await agent.sendSignal({ streamId, content: "hurry" });
    expect((await agent.generate(answer("one"))).status).toBe("completed");
    expect(JSON.stringify(model.calls[1]!.messages)).toContain("hurry");
    expect(causes()).toEqual(["ThreadCreated", "Suspended", "ExecutionTransition", "Resumed", "Terminal"]);
    expect(stored.map((batch) => batch.checkpoint.revision)).toEqual([1, 2, 3, 4, 5]);
    expect(standaloneFor(agent, threadId)).toBeUndefined();
  });

  it("keeps a signal sent as soon as the suspension is reported", async () => {
    const { agent, model } = standalone([call("ask"), DONE]);
    const events: StreamEvent[] = [];
    let sent: Promise<void> | undefined;
    // The execution still holds its Thread here: the signal comes after the snapshot and must join what is stored.
    for await (const event of agent.stream("question")) {
      events.push(event);
      if (event.type === streamHooks.suspended) sent = agent.sendSignal({ streamId: event.payload.streamId, content: "hurry" });
    }
    await sent;
    expect((await agent.generate(waiting(events).answer("one"))).status).toBe("completed");
    expect(JSON.stringify(model.calls[1]!.messages)).toContain("hurry");
  });

  it("stores the end when it fails after an answer", async () => {
    const { agent } = standalone([call("ask"), { error: new Error("provider down") }]);
    const { threadId, answer } = waiting(await collect(agent.stream("question")));
    expect(await agent.generate(answer("one"))).toMatchObject({ status: "failed", error: { message: "provider down" } });
    expect(causes()).toEqual(["ThreadCreated", "Suspended", "Resumed", "Terminal"]);
    expect(standaloneFor(agent, threadId)).toBeUndefined();
  });
});
