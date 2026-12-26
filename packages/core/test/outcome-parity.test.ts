import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  Agent,
  AssistantMessage,
  Controller,
  HumanMessage,
  MessageCodec,
  buildInstruction,
  defineEffect,
  defineInterruption,
  createTool,
  errorFromInfo,
  model as modelEvents,
  normalizeUsage,
  stateChanged,
  stream as streamEvents,
  BeavoryError,
  type AgentOptions,
  type ModelAdapter,
  type ModelChunk,
  type ModelSelection,
  type Plugin,
  type Stream,
  type StreamEvent,
} from "../src/index.js";
import { MockModel, type MockModelScript } from "../src/testing/mock-model.js";
import { MockRuntime } from "../src/testing/mock-runtime.js";
import { standaloneRuntime } from "../src/engine/runtime.js";
import { standaloneFor } from "../src/engine/continuation.js";
import { findSignalTarget } from "../src/engine/signal-delivery.js";
import { createMemoryBackend } from "../src/state/memory-backend.js";
import { ThreadService } from "../src/state/threads.js";

const OUTCOME_FIELDS = ["status", "reason", "tools", "usage", "interrupt", "error"] as const;
const VOLATILE_KEYS = new Set([
  "id", "threadId", "streamId", "checkpointId", "toolExecutionId", "pluginId",
  "startedAt", "endedAt", "createdAt", "resolvedAt",
]);

function pick(value: object, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((key) => [key, (value as Record<string, unknown>)[key]]));
}
/** Ids (including the Agent id that owns its tools) and timestamps differ between two fixtures. */
function normalize(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, normalize(item, name)]));
  return typeof value === "string" && key !== undefined && VOLATILE_KEYS.has(key) ? expect.any(String) : value;
}
function withoutCheckpointId<T extends object>(payload: T): Omit<T, "checkpointId"> {
  const { checkpointId: _checkpointId, ...outcome } = payload as T & { checkpointId?: string };
  return outcome;
}

const ask = createTool({
  payloadSchema: z.json(),
  name: "ask",
  description: "Ask",
  inputSchema: z.object({}),
  responseSchema: z.object({ a: z.number() }),
  execute: (_input, context) => context.suspend({ q: 1 }),
  resume: (value) => JSON.stringify(value),
});
const echo = createTool({
  name: "echo",
  description: "Echo",
  inputSchema: z.object({}),
  execute: () => "echoed",
});
/** A tool whose external acknowledgement is lost, so its outcome is unknown (as in recovery.test.ts). */
const write = createTool({
  name: "write",
  description: "Write",
  inputSchema: z.object({}),
  execute: () => {
    throw new BeavoryError("StorageUnavailable", "lost external acknowledgement");
  },
});
function call(name: string, usage?: MockModelScript["usage"]): MockModelScript {
  return {
    response: {
      message: MessageCodec.encode(
        new AssistantMessage([{ type: "tool-call", toolName: name, toolCallId: "call", arguments: {} }]),
      ),
    },
    ...(usage ? { usage } : {}),
  };
}
/** An adapter that reports usage only on its response, never as a `usage` chunk. */
function responseUsageOnly(responses: MockModelScript[]): ModelAdapter {
  let index = 0;
  return {
    ref: { providerId: "response-usage", modelId: "test" },
    validate() { },
    async *stream(): AsyncIterable<ModelChunk> {
      const { response, usage } = responses[index++]!;
      yield { type: "response", response: { ...response!, usage: normalizeUsage(usage ?? {}) } };
    },
  };
}
function text(value: string): MockModelScript["response"] {
  return { message: MessageCodec.encode(new AssistantMessage(value)) };
}
const retryPlugin: Plugin = {
  id: "retry",
  setup(beavory) {
    beavory.hook(modelEvents.recover, () => ({ decision: "retry" }));
  },
};
const stopPlugin: Plugin = {
  id: "stop",
  setup(beavory) {
    beavory.hook(streamEvents.before, () => ({ decision: "stop", reason: "policy" }));
  },
};

type Mode = "standalone" | "controller";
type Outcome = "completed" | "stopped" | "suspended";
async function start(
  mode: Mode,
  scripts: MockModelScript[],
  options: Partial<AgentOptions<ModelSelection>> = {},
  plugins: Plugin[] = [],
) {
  const agent = new Agent({ id: randomUUID(), model: new MockModel(scripts), tools: { ask, echo, write }, ...options });
  if (mode === "standalone") return { agent, dispose: () => agent.shutdown() };
  const controller = new Controller({ id: randomUUID(), agent, plugins });
  await controller.initialize();
  return { agent, dispose: () => controller.dispose() };
}
/** A standalone Agent has no hooks, so it stops on its turn limit instead of a `stream.before` policy. */
function setup(mode: Mode, outcome: Outcome) {
  if (outcome === "completed") return start(mode, [{ text: "answer" }]);
  if (outcome === "suspended") return start(mode, [call("ask"), { text: "done" }]);
  return mode === "controller"
    ? start(mode, [{ text: "unused" }], {}, [stopPlugin])
    : start(mode, [call("echo"), { text: "unused" }], { limits: { maxTurns: 1 } });
}
async function collect(stream: Stream): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) {
    if (event.type === streamEvents.error) throw errorFromInfo(event.payload.error);
    events.push(event);
  }
  return events;
}
/** Every event, including a trailing `stream.error`. */
async function drain(stream: Stream): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
function lastEnd(events: readonly StreamEvent[]) {
  const end = events.findLast(
    (event) => event.type === streamEvents.end || event.type === streamEvents.suspended,
  );
  if (end?.type !== streamEvents.end && end?.type !== streamEvents.suspended)
    throw new Error("No outcome event");
  return end;
}
function states(events: readonly StreamEvent[]) {
  return events.flatMap((event) => (event.type === stateChanged ? [event.payload.state] : []));
}
/** The snapshot `model.end` produces holds usage as `updateUsage` counts it; after the last call, the outcome's. */
function usageAtModelEnd(events: readonly StreamEvent[], index: number) {
  const next = events[events.flatMap((event, at) => (event.type === modelEvents.end ? [at] : [])).at(index)! + 1];
  if (next?.type !== stateChanged) throw new Error("model.end did not update the state");
  return next.payload.state.usage;
}
function expectUsageBeforeOutcome(events: readonly StreamEvent[]) {
  expect(usageAtModelEnd(events, -1)).toEqual(lastEnd(events).payload.usage);
}
function expectStateMirrors(events: readonly StreamEvent[]) {
  const end = lastEnd(events);
  const state = states(events).at(-1)!;
  expect(pick(state, OUTCOME_FIELDS)).toEqual(pick(end.payload, OUTCOME_FIELDS));
  expect(state).toMatchObject({ threadId: end.payload.threadId, streamId: end.payload.streamId });
}

describe.each<Mode>(["standalone", "controller"])("%s Agent", (mode) => {
  it.each<Outcome>(["completed", "stopped", "suspended"])(
    "generate equals stream for a %s outcome",
    async (outcome) => {
      const first = await setup(mode, outcome), second = await setup(mode, outcome);
      try {
        const generated = await first.agent.generate("question");
        const events = await collect(second.agent.stream("question"));
        const end = lastEnd(events);
        expect(generated.status).toBe(outcome);
        expect(normalize(generated)).toEqual(normalize(withoutCheckpointId(end.payload)));
        expectStateMirrors(events);
      } finally {
        await first.dispose();
        await second.dispose();
      }
    },
  );

  it("suspended outcome has endedAt null and the pending interrupt", async () => {
    const { agent, dispose } = await setup(mode, "suspended");
    try {
      const outcome = await agent.generate("question");
      expect(outcome).toMatchObject({
        status: "suspended",
        reason: null,
        startedAt: expect.any(String),
        endedAt: null,
        output: null,
        error: null,
        interrupt: { kind: "tool-result", status: "pending", payload: { q: 1 }, streamId: outcome.streamId },
      });
      expect(outcome.messages.map((message) => message.role)).toEqual(["assistant"]);
    } finally {
      await dispose();
    }
  });

  it("state usage grows after each model call", async () => {
    const { agent, dispose } = await start(mode, [
      call("echo", { inputTokens: 3 }),
      { text: "done", usage: { inputTokens: 4 } },
    ]);
    try {
      const events = await collect(agent.stream("question"));
      const firstUsage = events.findIndex((event) => event.type === modelEvents.usage);
      const after = states(events.slice(firstUsage))[0]!;
      expect(after.usage.metrics.inputTokens.knownTotal).toBe(3);
      const last = states(events).at(-1)!;
      expect(last.usage.metrics.inputTokens.knownTotal).toBe(7);
      expect(last.usage).toEqual(lastEnd(events).payload.usage);
      expectStateMirrors(events);
    } finally {
      await dispose();
    }
  });

  it("state usage counts a repeated report of one attempt once", async () => {
    const { agent, dispose } = await start(mode, [{
      chunks: [{ type: "usage", usage: normalizeUsage({ inputTokens: 2 }) }],
      response: { message: MessageCodec.encode(new AssistantMessage("answer")) },
      usage: { inputTokens: 5 },
    }]);
    try {
      const events = await collect(agent.stream("question"));
      const reports = events.flatMap((event, index) => (event.type === modelEvents.usage ? [index] : []));
      expect(reports).toHaveLength(2);
      // The snapshot right after each report, before `stream.end` sets the exact value.
      const [first, second] = reports.map((index) => states(events.slice(index))[0]!.usage.metrics.inputTokens);
      expect(first).toMatchObject({ knownTotal: 2, totalAttempts: 1 });
      expect(second).toEqual({ knownTotal: 5, knownAttempts: 1, totalAttempts: 1, coverage: "complete" });
      expectStateMirrors(events);
    } finally {
      await dispose();
    }
  });

  it("state usage reported only on a model response counts after that model call", async () => {
    const { agent, dispose } = await start(mode, [], {
      model: responseUsageOnly([
        { ...call("echo"), usage: { inputTokens: 6 } },
        { response: text("done"), usage: { inputTokens: 1 } },
      ]),
    });
    try {
      const events = await collect(agent.stream("question"));
      expect(events.some((event) => event.type === modelEvents.usage)).toBe(false);
      expect(usageAtModelEnd(events, 0).metrics.inputTokens.knownTotal).toBe(6);
      expectUsageBeforeOutcome(events);
    } finally {
      await dispose();
    }
  });

  it("a resumed viewer's usage includes attempts before the suspension", async () => {
    const { agent, dispose } = await start(mode, [
      call("ask", { inputTokens: 3 }),
      { text: "done", usage: { inputTokens: 4 } },
    ]);
    try {
      const suspended = await agent.generate("question");
      expect(suspended.usage.metrics.inputTokens.knownTotal).toBe(3);
      const events = await collect(agent.stream({ resume: { interrupt: suspended.interrupt!, value: { a: 1 } } }));
      const firstUsage = events.findIndex((event) => event.type === modelEvents.usage);
      expect(states(events.slice(firstUsage))[0]!.usage.metrics.inputTokens.knownTotal).toBe(7);
      expect(lastEnd(events).payload).toMatchObject({ status: "completed", streamId: suspended.streamId });
      expectStateMirrors(events);
    } finally {
      await dispose();
    }
  });

  it.each(mode === "controller" ? ["resume", "recover"] as const : ["resume"] as const)(
    "generate equals stream for %s inputs",
    async (kind) => {
      const fixture = () => (kind === "resume" ? setup(mode, "suspended") : start(mode, [call("write")]));
      const first = await fixture(), second = await fixture();
      try {
        const continuation = async (agent: Agent) => {
          const outcome = await agent.generate("question");
          return kind === "resume"
            ? { resume: { interrupt: outcome.interrupt!, value: { a: 1 } } }
            : { recover: { threadId: outcome.threadId, streamId: outcome.streamId } };
        };
        const generated = await first.agent.generate(await continuation(first.agent));
        const events = await collect(second.agent.stream(await continuation(second.agent)));
        expect(generated.status).toBe(kind === "resume" ? "completed" : "cancelled");
        expect(normalize(generated)).toEqual(normalize(lastEnd(events).payload));
        expectStateMirrors(events);
      } finally {
        await first.dispose();
        await second.dispose();
      }
    },
  );

  it("generate resolves a failed outcome when the provider fails", async () => {
    const scripts = () => [{ error: new Error("provider failed") }];
    const first = await start(mode, scripts()), second = await start(mode, scripts());
    try {
      const generated = await first.agent.generate("question");
      const events = await drain(second.agent.stream("question"));
      expect(generated).toMatchObject({ status: "failed", error: { source: "provider" } });
      expect(events.some((event) => event.type === streamEvents.error)).toBe(false);
      expect(normalize(generated)).toEqual(normalize(lastEnd(events).payload));
      expectStateMirrors(events);
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });

  it("generate resolves a cancelled outcome when its signal aborts mid-run", async () => {
    const started = Promise.withResolvers<void>();
    const block = createTool({
      name: "block",
      description: "Block",
      inputSchema: z.object({}),
      execute: (_input, context) => {
        started.resolve();
        return new Promise<string>((_resolve, reject) =>
          context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true }),
        );
      },
    });
    const { agent, dispose } = await start(mode, [call("block"), { text: "unused" }], { tools: { block } });
    try {
      const abort = new AbortController();
      const generated = agent.generate("question", { signal: abort.signal });
      await started.promise;
      abort.abort("user");
      await expect(generated).resolves.toMatchObject({ status: "cancelled" });
    } finally {
      await dispose();
    }
  });

  it("generate resolves an interrupted outcome when a tool outcome is unknown", async () => {
    const first = await start(mode, [call("write")]), second = await start(mode, [call("write")]);
    try {
      const generated = await first.agent.generate("question");
      const events = await drain(second.agent.stream("question"));
      expect(generated).toMatchObject({
        status: "interrupted",
        endedAt: null,
        error: { code: "StorageUnavailable" },
      });
      // Like the `stream.error` it replaces, the outcome ends the stream's signal target.
      await expect(first.agent.sendSignal({ streamId: generated.streamId, content: "late" })).rejects.toMatchObject({
        code: "StreamNotFound",
      });
      expect(events.some((event) => event.type === streamEvents.error)).toBe(false);
      expect(normalize(generated)).toEqual(normalize(lastEnd(events).payload));
      expectStateMirrors(events);
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });
});

it("state usage counts a failed, retried attempt like the outcome", async () => {
  const { agent, dispose } = await start("controller", [
    { error: new BeavoryError("ProviderError", "failed") },
    { text: "done", usage: { inputTokens: 4 } },
  ], {}, [retryPlugin]);
  try {
    const events = await collect(agent.stream("question"));
    expect(events.filter((event) => event.type === modelEvents.error)).toHaveLength(1);
    const report = events.findIndex((event) => event.type === modelEvents.usage);
    expect(states(events.slice(report))[0]!.usage.metrics.inputTokens).toMatchObject({
      totalAttempts: 2, coverage: "partial",
    });
    expect(lastEnd(events).payload.usage.metrics.inputTokens).toEqual({
      knownTotal: 4, knownAttempts: 1, totalAttempts: 2, coverage: "partial",
    });
    expectUsageBeforeOutcome(events);
  } finally {
    await dispose();
  }
});

it("generate rejects when the signal was aborted before admission", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: "unused" }] });
  try {
    await expect(h.agent.generate("question", { signal: AbortSignal.abort() })).rejects.toMatchObject({
      code: "Cancelled",
    });
    // Nothing ran, so the Controller-bound Agent did not create a Thread either.
    expect(await h.backend.threads.list()).toEqual([]);
    expect(h.provider.calls).toHaveLength(0);
  } finally {
    await h.dispose();
  }
});

describe("a stream that ends with stream.error after admission", () => {
  /** Fails every commit once `armed` is set by a hook that runs after admission. */
  async function failingHarness(after: typeof streamEvents.started | typeof streamEvents.resumed) {
    const backend = createMemoryBackend(), commit = backend.commits.commit;
    let armed = false;
    backend.commits.commit = async (batch, lease) => {
      if (armed) throw new BeavoryError("CommitConflict", "another writer committed");
      return commit(batch, lease);
    };
    const h = await MockRuntime.create({
      backend,
      tools: { ask },
      modelScripts: [call("ask"), { text: "unused" }],
      plugins: [{ id: "arm", setup(beavory) { beavory.hook(after, () => { armed = true; }); } }],
    });
    return h;
  }

  it("rejects generate with that error once, without another diagnostic", async () => {
    const h = await failingHarness(streamEvents.started);
    try {
      await expect(h.agent.generate("question")).rejects.toMatchObject({ code: "CommitConflict" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(h.controller.diagnostics.map((error) => error.code)).toEqual(["CommitConflict"]);
    } finally {
      await h.dispose();
    }
  });

  it("rejects an observer once", async () => {
    const h = await failingHarness(streamEvents.started);
    try {
      const thread = await h.createThread();
      const rejected: string[] = [];
      const closed = Promise.withResolvers<void>();
      h.admit(
        { kind: "input", threadId: thread.id, model: h.provider.ref, input: [] },
        {
          kind: "observer",
          observe: () => { },
          rejected: (error) => rejected.push(error.code),
          closed: () => closed.resolve(),
        },
      );
      await closed.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rejected).toEqual(["CommitConflict"]);
    } finally {
      await h.dispose();
    }
  });

  it("releases a continuation's signal target and stream id", async () => {
    const h = await failingHarness(streamEvents.resumed);
    try {
      const suspended = await h.agent.generate("question");
      const events = await drain(h.agent.stream({ resume: { interrupt: suspended.interrupt!, value: { a: 1 } } }));
      expect(events.find((event) => event.type === streamEvents.error)).toMatchObject({ payload: { error: { code: "CommitConflict" } } });
      expect(h.controller.diagnostics.map((error) => error.code)).not.toContain("AdmissionFailed");
      await expect(h.agent.sendSignal({ streamId: suspended.streamId, content: "late" })).rejects.toMatchObject({
        code: "StreamNotFound",
      });
      expect(() => h.agent.stream("again", { id: suspended.streamId }).abort()).not.toThrow();
    } finally {
      await h.dispose();
    }
  });
});

it("delivers stream.error when preparation rejects with undefined", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: "unused" }] });
  try {
    const thread = await h.createThread();
    const events = await drain(h.agent.admit(
      { kind: "input", threadId: thread.id, model: h.provider.ref, input: [] },
      { kind: "iterator" },
      () => Promise.reject(undefined),
    ));
    expect(events.filter((event) => event.type === streamEvents.error).map((event) => event.payload)).toEqual([
      expect.objectContaining({ target: "execution", persistedStatus: null, error: expect.objectContaining({ message: "undefined" }) }),
    ]);
    expect(h.provider.calls).toHaveLength(0);
  } finally {
    await h.dispose();
  }
});

it("the stored stream record carries the interrupted outcome's status, reason and error", async () => {
  const { agent, dispose } = await start("controller", [call("write")]);
  try {
    const outcome = await agent.generate("question");
    expect(outcome.error).toMatchObject({ code: "StorageUnavailable" });
    const record = await agent.backend.executions.get("streams", outcome.streamId);
    expect(pick(record!, ["status", "reason", "error"])).toEqual(pick(outcome, ["status", "reason", "error"]));
  } finally {
    await dispose();
  }
});

it("an interrupted outcome is reported as a diagnostic and its usage equals the record's directUsage", async () => {
  const agent = new Agent({
    id: randomUUID(),
    model: new MockModel([call("write", { inputTokens: 3, outputTokens: 2 })]),
    tools: { write },
  });
  const controller = new Controller({ id: randomUUID(), agent });
  await controller.initialize();
  try {
    const outcome = await agent.generate("question");
    expect(outcome).toMatchObject({ status: "interrupted", error: { code: "StorageUnavailable" } });
    expect(controller.diagnostics.map((error) => error.code)).toEqual(["StorageUnavailable"]);
    const record = await agent.backend.executions.get("streams", outcome.streamId);
    expect(outcome.usage.metrics.inputTokens).toMatchObject({ knownTotal: 3 });
    expect(record!.directUsage).toEqual(outcome.usage);
  } finally {
    await controller.dispose();
  }
});

it("a recovered interrupted stream drops the error it was interrupted with", async () => {
  let calls = 0;
  const flaky = createTool({
    payloadSchema: z.json(),
    name: "flaky",
    description: "Flaky",
    inputSchema: z.object({}),
    responseSchema: z.object({ a: z.number() }),
    execute: (_input, context) => {
      if (calls++ === 0) throw new BeavoryError("StorageUnavailable", "lost external acknowledgement");
      return context.suspend({ q: 1 });
    },
    recovery: { idempotencyKey: (_input, { id }) => id, reconcile: async () => ({ status: "safeToRetry" as const }) },
  });
  const { agent, dispose } = await start("controller", [call("flaky"), { text: "unused" }], { tools: { flaky } });
  try {
    const interrupted = await agent.generate("question");
    expect(interrupted).toMatchObject({ status: "interrupted", error: { code: "StorageUnavailable" } });
    const recovered = await agent.generate({ recover: { threadId: interrupted.threadId, streamId: interrupted.streamId } });
    expect(recovered).toMatchObject({ status: "suspended", error: null });
    expect(await agent.backend.executions.get("streams", recovered.streamId)).toMatchObject({ status: "suspended", error: null });
  } finally {
    await dispose();
  }
});

describe("Session state fields equal generate for the same script", () => {
  const block = () => {
    const running = Promise.withResolvers<void>();
    const tool = createTool({
      name: "block",
      description: "Block",
      inputSchema: z.object({}),
      execute: () => {
        running.resolve();
        return new Promise<string>(() => { });
      },
    });
    return { tool, running: running.promise };
  };
  const scripts = {
    completed: () => [{ text: "answer", usage: { inputTokens: 2 } }],
    failed: () => [{ error: new Error("provider failed") }],
    interrupted: () => [call("write")],
    cancelled: () => [call("block"), { text: "unused" }],
  } satisfies Record<string, () => MockModelScript[]>;

  it.each(Object.keys(scripts) as (keyof typeof scripts)[])("for a %s outcome", async (outcome) => {
    const generating = block(), following = block();
    const agentFor = (blocker: ReturnType<typeof block>) => new Agent({
      id: randomUUID(),
      model: new MockModel(scripts[outcome]()),
      tools: { ask, echo, write, block: blocker.tool },
    });
    const first = agentFor(generating), second = agentFor(following);
    const controllers = [first, second].map((agent) => new Controller({ id: randomUUID(), agent }));
    await Promise.all(controllers.map((controller) => controller.initialize()));
    try {
      const abort = new AbortController();
      const generated = first.generate("question", { signal: abort.signal });
      if (outcome === "cancelled") {
        await generating.running;
        abort.abort("stop");
      }
      const generatedOutcome = await generated;

      const session = await controllers[1]!.createSession();
      const thread = await session.thread.create();
      const sessionAbort = new AbortController();
      const receipt = await session.followUp("question", { signal: sessionAbort.signal });
      if (outcome === "cancelled") {
        await following.running;
        sessionAbort.abort("stop");
      }
      await vi.waitFor(() => expect(session.isIdle()).toBe(true));
      const state = session.state.get();
      expect(generatedOutcome.status).toBe(outcome);
      expect(state.streamId).toBe(receipt.streamId);
      expect(normalize(pick(state, OUTCOME_FIELDS))).toEqual(normalize(pick(generatedOutcome, OUTCOME_FIELDS)));
      expect(pick((await thread.getStream(receipt.streamId))!, ["status", "reason", "error"]))
        .toEqual(pick(state, ["status", "reason", "error"]));
    } finally {
      await Promise.all(controllers.map((controller) => controller.dispose()));
    }
  });
});

describe("an execution that does not store its steps behaves like one that does", () => {
  const MODEL = { providerId: "mock", modelId: "test" };
  const counter = { namespace: "count", version: 1, schema: z.object({ text: z.string() }), initial: { text: "" } };
  const effect = defineEffect({
    id: "charge",
    version: 1,
    inputSchema: z.string(),
    outputSchema: z.string(),
    execute: async (value) => value + (value === "nul" ? "\u0000" : " charged"),
  });
  const agentFor = (scripts: MockModelScript[], tools: AgentOptions<ModelSelection>["tools"] = {}) =>
    new Agent({ id: randomUUID(), model: new MockModel(scripts), tools: { ask, echo, write, ...tools } });

  /** Event order, payloads and errors; checkpoints and the snapshots a slow consumer coalesces are left out. */
  const observed = (events: readonly StreamEvent[]) => normalize(events.flatMap((event) => {
    if (event.type === "checkpoint.committed" || event.type === stateChanged) return [];
    return [JSON.parse(JSON.stringify([event.type, event.payload], (key, value) =>
      /durationMs|OutputMs|lastKnownCheckpointId|^(messageId|attemptId|turnId|partId|parentToolExecutionId|interruptId)$/.test(key) ? null : value))];
  }));
  const NUL = "a\u0000b";
  const thrower = (name: string, execute: Parameters<typeof createTool>[0]["execute"]) =>
    createTool({ name, description: name, inputSchema: z.object({}), execute });
  const nulPayload = createTool({
    name: "nulPayload", description: "Ask", inputSchema: z.object({}), payloadSchema: z.string(), responseSchema: z.string(),
    execute: (_input, context) => context.suspend(NUL),
  });
  const aux = thrower("aux", async (_input, context) => {
    let text = "";
    for await (const chunk of context.models.stream({ model: MODEL, instructions: buildInstruction([]), messages: [], tools: [] }))
      if (chunk.type === "text.delta") text += chunk.delta;
    return text;
  });

  it.each<[string, string, () => { scripts: MockModelScript[]; tools?: AgentOptions<ModelSelection>["tools"]; input?: string }, object]>([
    ["success", "completed", () => ({ scripts: [call("echo"), { text: "done" }] }), {}],
    ["a model error", "failed", () => ({ scripts: [{ error: new Error("down") }] }), { source: "provider" }],
    ["a tool error", "completed", () => ({
      scripts: [call("broken"), { text: "done" }], tools: { broken: thrower("broken", () => { throw new Error("broke"); }) },
    }), {}],
    ["an unknown tool outcome", "interrupted", () => ({ scripts: [call("write")] }), { code: "StorageUnavailable" }],
    ["an auxiliary model call", "completed", () => ({ scripts: [call("aux"), { text: "side" }, { text: "done" }], tools: { aux } }), {}],
    ["U+0000 in the input", "stream.error", () => ({ scripts: [{ text: "unused" }], input: NUL }), { code: "InvalidMessage" }],
    ["U+0000 in the reply", "failed", () => ({ scripts: [{ text: NUL }] }), { code: "InvalidMessage" }],
    ["U+0000 in a suspension payload", "stream.error", () => ({ scripts: [call("nulPayload")], tools: { nulPayload } }), {
      code: "InvalidData", details: { target: "record", issues: ["records.3.data: expected text without U+0000 or lone surrogates"] },
    }],
  ])("for %s", async (_name, status, fixture, error) => {
    const runs = await Promise.all((["standalone", "controller"] as const).map(async (mode) => {
      const { scripts, tools, input } = fixture();
      const agent = agentFor(scripts, tools);
      const controller = mode === "controller" ? new Controller({ id: randomUUID(), agent }) : undefined;
      await controller?.initialize();
      try {
        return await drain(agent.stream(input ?? "question"));
      } finally {
        await (controller ? controller.dispose() : agent.shutdown());
      }
    }));
    const end = runs[0]!.findLast((event) => event.type === streamEvents.end || event.type === streamEvents.error)!;
    if (status === streamEvents.error) expect(end.type).toBe(status);
    else expect(end.payload).toMatchObject({ status });
    if (Object.keys(error).length) expect(end.payload).toMatchObject({ error });
    // The Controller names itself in no payload, so the two sequences are equal, `persistedStatus` included.
    expect(observed(runs[0]!)).toEqual(observed(runs[1]!));
  });

  it("for a payload that cannot be stored after an answer", async () => {
    const runs = await Promise.all((["standalone", "controller"] as const).map(async (mode) => {
      const { agent, dispose } = await start(mode, ["ask", "echo", "nulPayload"].map((name) => ({ toolCalls: [{ name, input: {} }] })), { tools: { ask, echo, nulPayload } });
      try {
        const { interrupt } = await agent.generate("question");
        return await drain(agent.stream({ resume: { interrupt: interrupt!, value: { a: 1 } } }));
      } finally {
        await dispose();
      }
    }));
    // The issue's path counts the records of the failing step, not everything a standalone execution stores at its end.
    expect(runs[0]!.find((event) => event.type === streamEvents.error)?.payload)
      .toMatchObject({ persistedStatus: "running", error: { code: "InvalidData", details: { target: "record" } } });
    expect(observed(runs[0]!)).toEqual(observed(runs[1]!));
  });

  it("for an abort while a tool runs", async () => {
    const runs = await Promise.all((["standalone", "controller"] as const).map(async (mode) => {
      const running = Promise.withResolvers<void>();
      const block = thrower("block", () => { running.resolve(); return new Promise<string>(() => { }); });
      const { agent, dispose } = await start(mode, [call("block")], { tools: { block } });
      try {
        const stream = agent.stream("question"), events = drain(stream);
        await running.promise;
        await agent.abort(stream.id!, { reason: "stop" });
        return await events;
      } finally {
        await dispose();
      }
    }));
    expect(lastEnd(runs[0]!).payload).toMatchObject({ status: "cancelled", reason: "stop" });
    expect(observed(runs[0]!)).toEqual(observed(runs[1]!));
  });

  /** A standalone Agent takes no plugins, so these give its runtime some, once storing every step and once not. */
  async function withPlugin(plugin: () => Plugin, scripts: () => MockModelScript[], tools: AgentOptions<ModelSelection>["tools"] = {}) {
    return Promise.all([false, true].map(async (storesSteps) => {
      const agent = agentFor(scripts(), tools);
      const { storesSteps: _storesSteps, ...runtime } = standaloneRuntime(agent.id, agent.listTools());
      await runtime.hooks.initialize([plugin()]);
      const thread = await new ThreadService(runtime.backend).create();
      try {
        const events = await drain(agent.admit(
          { kind: "input", threadId: thread.id, model: MODEL, input: [MessageCodec.encode(new HumanMessage("question"))] },
          { kind: "iterator" },
          undefined,
          storesSteps ? runtime : { ...runtime, storesSteps: false },
        ));
        return { events, thread, checkpoints: await runtime.backend.checkpoints.list(thread.id) };
      } finally {
        await agent.shutdown();
      }
    }));
  }

  it("for plugin state that cannot be stored", async () => {
    const [unstored, stored] = await withPlugin(() => ({
      id: "probe",
      setup(beavory) {
        const state = beavory.state.define(counter);
        beavory.hook("tool.before", async (_event, context) => {
          context.state.update(state, { text: NUL });
          await context.state.commit();
          return undefined;
        });
      },
    }), () => [call("echo"), { text: "unused" }]);
    const end = unstored!.events.find((event) => event.type === streamEvents.error);
    expect(end).toMatchObject({
      type: streamEvents.error,
      payload: {
        persistedStatus: "running",
        error: { code: "InvalidData", details: { target: "state", namespace: "count" } },
      },
    });
    expect(observed(unstored!.events)).toEqual(observed(stored!.events));
  });

  it("for a policy that suspends with a payload that cannot be stored", async () => {
    const approval = defineInterruption({
      id: "approval", version: 1, responseSchema: z.boolean(), payloadSchema: z.string(), resolve: () => ({ decision: "allow" }),
    });
    const [unstored, stored] = await withPlugin(() => ({
      id: "probe",
      setup(beavory) {
        beavory.interruptions.register(approval);
        beavory.hook("tool.before", (_event, context) => context.suspend(approval, NUL));
      },
    }), () => [call("echo"), { text: "unused" }]);
    const issue = (events: readonly StreamEvent[]) => {
      const event = events.find((value) => value.type === streamEvents.error);
      return event?.type === streamEvents.error ? event.payload.error.details : undefined;
    };
    expect(issue(unstored!.events)).toMatchObject({ target: "record" });
    expect(issue(unstored!.events)).toEqual(issue(stored!.events));
    expect(observed(unstored!.events)).toEqual(observed(stored!.events));
  });

  it("for plugin state commits and effects", async () => {
    const seen: unknown[][] = [];
    const [unstored, stored] = await withPlugin(() => {
      const log: unknown[] = [];
      seen.push(log);
      return {
        id: "probe",
        setup(beavory) {
          const state = beavory.state.define(counter);
          beavory.effects.register(effect);
          beavory.hook("tool.before", async (_event, context) => {
            context.state.update(state, { text: "kept" });
            log.push(typeof await context.state.commit(), context.state.get(state));
            const charge = (input: string, key: string) =>
              context.effects.execute(effect, input, { key }).catch((error: { code: string }) => error.code);
            log.push(await charge("one", "k"), await charge("one", "k"), await charge("two", "k"), await charge("nul", "n"));
            return undefined;
          });
        },
      };
    }, () => [call("echo"), { text: "done" }]);
    expect(seen[0]).toEqual(["string", { text: "kept" }, "one charged", "one charged", "EffectKeyConflict", "InvalidData"]);
    expect(seen[1]).toEqual(seen[0]);
    expect(observed(unstored!.events)).toEqual(observed(stored!.events));
    expect(unstored!.checkpoints).toHaveLength(1);
  });
});

describe("an abort while a resume is on its way", () => {
  /** Microtasks between the resume and what follows it. After a macrotask its tool may have run already. */
  const DELAYS = [0, 1, 3, 6, 10, 20, 40, 100, 400];
  const counting = (ran: () => void) => createTool({
    name: "ask", description: "Ask", inputSchema: z.object({}), payloadSchema: z.json(), responseSchema: z.object({ a: z.number() }),
    execute: (_input, context) => context.suspend({ q: 1 }),
    resume: () => { ran(); return "ok"; },
  });
  // Without a fixed call id, so that it can ask twice.
  const ASK: MockModelScript = { toolCalls: [{ name: "ask", input: {} }] };
  /** Suspends, resumes without waiting, and says how the resumed run ended and how often its tool ran. */
  async function resuming(mode: Mode, value: { a: number }, act: (agent: Agent, first: Stream) => Promise<unknown>, turns: number) {
    let ran = 0;
    const { agent, dispose } = await start(mode, [ASK, ASK, { text: "done" }], { tools: { ask: counting(() => { ran++; }) } });
    try {
      const first = agent.stream("question");
      const interrupt = lastEnd(await drain(first)).payload.interrupt!;
      const resumed = agent.generate({ resume: { interrupt, value } })
        .then(({ status, reason }) => ({ status, reason }), (error: BeavoryError) => ({ code: error.code }));
      for (let turn = 0; turn < turns; turn++) await null;
      const acted = await act(agent, first).then(() => "accepted", (error: BeavoryError) => error.code);
      return { ...(await resumed), acted, ran };
    } finally {
      await dispose();
    }
  }
  const BOTH = ["standalone", "controller"] as const;

  it.each(BOTH)("cancels the resumed run with the reason and runs no tool (%s)", async (mode) => {
    for (const turns of DELAYS)
      expect([turns, await resuming(mode, { a: 1 }, (agent, first) => agent.abort(first.id!, { reason: "stop" }), turns)])
        .toEqual([turns, { status: "cancelled", reason: "stop", acted: "accepted", ran: 0 }]);
  });

  it.each(BOTH)("cancels the resumed run also while the suspended one still unwinds (%s)", async (mode) => {
    let ran = 0;
    const { agent, dispose } = await start(mode, [ASK, { text: "done" }], { tools: { ask: counting(() => { ran++; }) } });
    try {
      let resumed: Promise<unknown> | undefined, aborted: Promise<void> | undefined;
      for await (const event of agent.stream("question"))
        if (event.type === streamEvents.suspended) {
          resumed = agent.generate({ resume: { interrupt: event.payload.interrupt!, value: { a: 1 } } });
          aborted = agent.abort(event.payload.streamId, { reason: "stop" });
        }
      await aborted;
      expect(await resumed).toMatchObject({ status: "cancelled", reason: "stop" });
      expect(ran).toBe(0);
    } finally {
      await dispose();
    }
  });

  it.each(BOTH)("does not wait for a second answer to the same question (%s)", async (mode) => {
    let ran = 0;
    const { agent, dispose } = await start(mode, [call("ask"), { text: "done" }], { tools: { ask: counting(() => { ran++; }) } });
    try {
      const { interrupt, streamId } = await agent.generate("question");
      const answer = { resume: { interrupt: interrupt!, value: { a: 1 } } };
      const results = Promise.allSettled([agent.generate(answer), agent.generate(answer)]);
      await agent.abort(streamId, { reason: "stop" });
      expect((await results)[0]).toMatchObject({ status: "fulfilled", value: { status: "cancelled", reason: "stop" } });
      expect(ran).toBe(0);
    } finally {
      await dispose();
    }
  });

  it.each(BOTH)("cancels what a rejected answer left waiting (%s)", async (mode) => {
    for (const turns of DELAYS)
      expect([turns, await resuming(mode, { a: "bad" } as never, (agent, first) => agent.abort(first.id!, { reason: "stop" }), turns)])
        .toEqual([turns, { code: "InvalidData", acted: "accepted", ran: 0 }]);
  });

  it.each(BOTH)("lets the resume win over the old handle, also when the run suspends again (%s)", async (mode) => {
    for (const turns of DELAYS)
      expect([turns, await resuming(mode, { a: 1 }, async (_agent, first) => first.abort("stale"), turns)])
        .toEqual([turns, { status: "suspended", reason: null, acted: "accepted", ran: 1 }]);
  });

  it.each(BOTH)("refuses a resume that comes after the old handle's abort (%s)", async (mode) => {
    for (const [settled, reason] of [[false, "leave"], [true, "leave"], [false, ""], [true, ""]] as const) {
      const { agent, dispose } = await start(mode, [ASK, { text: "unused" }]);
      try {
        const first = agent.stream("question");
        const interrupt = lastEnd(await drain(first)).payload.interrupt!;
        if (settled) await new Promise((resolve) => setImmediate(resolve));
        first.abort(reason);
        await expect((async () => agent.generate({ resume: { interrupt, value: { a: 1 } } }))()).rejects.toMatchObject({ code: expect.any(String) });
      } finally {
        await dispose();
      }
    }
  });

  it.each(BOTH)("ends the resumed run on shutdown before its tool runs (%s)", async (mode) => {
    for (const turns of DELAYS) {
      const { ran, ...end } = await resuming(mode, { a: 1 }, (agent) => agent.shutdown(), turns);
      expect([turns, ran]).toEqual([turns, 0]);
      expect([{ code: "Disposed", acted: "accepted" }, { status: "cancelled", reason: "Cancelled", acted: "accepted" }]).toContainEqual(end);
    }
  });

  it.each(BOTH)("keeps the run waiting when the abort's reason cannot be stored (%s)", async (mode) => {
    const { agent, dispose } = await start(mode, [call("ask"), { text: "done" }]);
    try {
      const { interrupt, streamId } = await agent.generate("question", { id: "again" });
      await expect(agent.abort(streamId, { reason: "a\u0000b" })).rejects.toMatchObject({ code: "InvalidData" });
      expect(await agent.generate({ resume: { interrupt: interrupt!, value: { a: 1 } } })).toMatchObject({ status: "completed" });
      expect([agent["reservedStreamIds"].size, agent["pendingModels"].size]).toEqual([0, 0]);
    } finally {
      await dispose();
    }
  });
});

describe("an abort that is accepted is not lost", () => {
  const ASK: MockModelScript = { toolCalls: [{ name: "ask", input: {} }] };
  const NUL = "a\u0000b";
  const BOTH = ["standalone", "controller"] as const;
  /** `ask` that counts how often its answer runs. */
  function counted() {
    const calls = { ran: 0 };
    const tool = createTool({
      name: "ask", description: "Ask", inputSchema: z.object({}), payloadSchema: z.json(), responseSchema: z.object({ a: z.number() }),
      execute: (_input, context) => context.suspend({ q: 1 }),
      resume: () => { calls.ran++; return "ok"; },
    });
    return { calls, tools: { ask: tool } };
  }
  const answer = (interrupt: { id: string }) => ({ resume: { interrupt: interrupt as never, value: { a: 1 } } });
  const onSuspended = (run: (payload: { streamId: string; interrupt: { id: string } | null }) => unknown): Plugin => ({
    id: "on-suspended",
    setup(beavory) { beavory.hook("stream.suspended", ({ payload }) => { run(payload); }); },
  });

  it("keeps the old standalone handle out of a later resume when its cancel failed", async () => {
    const { calls, tools } = counted();
    const { agent, dispose } = await start("standalone", [ASK, ASK, { text: "unused" }], { tools });
    try {
      const first = agent.stream("question");
      let interrupt: { id: string } | null = null;
      for await (const event of first) if (event.type === streamEvents.suspended) {
        interrupt = event.payload.interrupt;
        const { threads } = standaloneFor(agent, first.threadId)!.backend, get = threads.get.bind(threads);
        // Letting go of a suspended run reads nothing: the cancel's own read is the first.
        let reads = 0;
        threads.get = async (id) => { if (++reads === 1) throw new Error("lost"); return get(id); };
        first.abort("leave");
      }
      await new Promise((resolve) => setImmediate(resolve));
      const resumed = agent.generate(answer(interrupt!));
      first.abort("stale");
      expect(await resumed).toMatchObject({ status: "suspended" });
      await new Promise((resolve) => setImmediate(resolve));
      expect(standaloneFor(agent, first.threadId)).toBeDefined();
      expect(calls.ran).toBe(1);
    } finally {
      await dispose();
    }
  });

  it.each(BOTH)("refuses a reason that cannot be stored before anything stops (%s)", async (mode) => {
    const { agent, dispose } = await start(mode, [ASK, { text: "done" }]);
    const running = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
    const block = createTool({
      name: "block", description: "Block", inputSchema: z.object({}), execute: async (_input, { signal }) => {
        running.resolve();
        await go.promise;
        return signal.aborted ? "aborted" : "ran";
      }
    });
    const other = await start(mode, [call("block"), { text: "done" }], { tools: { block } });
    const refused = { code: "InvalidData", details: { target: "record", issues: ["reason: expected text without U+0000 or lone surrogates"] } };
    try {
      let aborting: Promise<unknown> | undefined, interrupt: { id: string } | null = null;
      const first = agent.stream("question");
      for await (const event of first) if (event.type === streamEvents.suspended) {
        interrupt = event.payload.interrupt;
        aborting = expect(agent.abort(event.payload.streamId, { reason: NUL })).rejects.toMatchObject(refused);
      }
      await aborting;
      expect(await agent.generate(answer(interrupt!))).toMatchObject({ status: "completed" });

      const run = other.agent.stream("question"), events = drain(run);
      await running.promise;
      await expect(other.agent.abort(run.id!, { reason: NUL })).rejects.toMatchObject(refused);
      go.resolve();
      expect(lastEnd(await events).payload).toMatchObject({ status: "completed" });
    } finally {
      await Promise.all([dispose(), other.dispose()]);
    }
  });

  it.each(BOTH)("cancels a waiting run with the default reason when its handle's reason cannot be stored (%s)", async (mode) => {
    const { agent, dispose } = await start(mode, [ASK]);
    try {
      const first = agent.stream("question"), interrupt = lastEnd(await drain(first)).payload.interrupt!;
      first.abort(NUL);
      await vi.waitFor(() => expect(agent["reservedStreamIds"].size).toBe(0));
      await expect((async () => agent.generate(answer(interrupt)))()).rejects.toMatchObject({ code: expect.any(String) });
    } finally {
      await dispose();
    }
  });

  it.each(["standalone signal", "standalone handle", "controller signal", "controller handle"])("cancels with the default reason when the reason of a %s cannot be stored", async (name) => {
    const [mode, via] = name.split(" ") as [Mode, string];
    const { agent, dispose } = await start(mode, [{ text: "unused", gate: new Promise<void>(() => { }) }]);
    try {
      const control = new AbortController(), events: StreamEvent[] = [];
      const run = agent.stream("question", { signal: control.signal });
      for await (const event of run) {
        events.push(event);
        if (event.type === modelEvents.start) (via === "signal" ? control : run).abort(NUL);
      }
      expect(lastEnd(events).payload).toMatchObject({ status: "cancelled", reason: "Cancelled" });
    } finally {
      await dispose();
    }
  });

  it("cancels the run that a stream.suspended hook resumed and aborted", async () => {
    const { calls, tools } = counted();
    let resumed: Promise<unknown> | undefined, aborted: Promise<void> | undefined;
    const { agent, dispose } = await start("controller", [ASK, { text: "unused" }], { tools }, [onSuspended(({ streamId, interrupt }) => {
      resumed = agent.generate(answer(interrupt!));
      aborted = agent.abort(streamId, { reason: "stop" });
    })]);
    try {
      await agent.generate("question");
      await aborted;
      expect(await resumed).toMatchObject({ status: "cancelled", reason: "stop" });
      expect(calls.ran).toBe(0);
    } finally {
      await dispose();
    }
  });

  it.each(["at once", "awaited"])("cancels the run whose stream.suspended hook aborts the Session, %s", async (how) => {
    let session!: Awaited<ReturnType<Controller["createSession"]>>;
    const agent = agentWithAsk();
    const controller = new Controller({
      id: randomUUID(), agent, plugins: [{
        id: "aborts",
        setup(beavory) {
          beavory.hook("stream.suspended", async () => {
            const aborting = session.abort({ reason: "stop" });
            if (how === "awaited") await aborting;
          });
        },
      }]
    });
    await controller.initialize();
    try {
      session = await controller.createSession();
      const thread = await session.thread.create();
      const { streamId } = await session.followUp("question");
      await vi.waitFor(async () => expect(await thread.getStream(streamId)).toMatchObject({ status: "cancelled", reason: "stop" }));
    } finally {
      await controller.dispose();
    }
  });
  const agentWithAsk = (tools = counted().tools) => new Agent({ id: randomUUID(), model: new MockModel([ASK, { text: "unused" }]), tools });

  it("cancels a Session's resume at any point on its way", async () => {
    for (let turns = 0; turns <= 40; turns++) {
      const { calls, tools } = counted(), agent = agentWithAsk(tools);
      const controller = new Controller({ id: randomUUID(), agent });
      await controller.initialize();
      try {
        const session = await controller.createSession(), thread = await session.thread.create();
        const { streamId } = await session.followUp("question");
        await vi.waitFor(() => expect(session.state.get().status).toBe("suspended"));
        const resumed = session.resume({ interrupt: session.state.get().interrupt! as never, value: { a: 1 } }).catch(() => undefined);
        for (let turn = 0; turn < turns; turn++) await null;
        await session.abort({ reason: "stop" });
        await resumed;
        expect([turns, calls.ran, await thread.getStream(streamId)]).toMatchObject([turns, 0, { status: "cancelled", reason: "stop" }]);
        await vi.waitFor(() => expect(session.isIdle()).toBe(true));
      } finally {
        await controller.dispose();
      }
      expect(agent["reservedStreamIds"].size).toBe(0);
    }
  });

  it("cancels a Session's execution that a resume left waiting again", async () => {
    const { calls, tools } = counted();
    const agent = new Agent({ id: randomUUID(), model: new MockModel([ASK, ASK]), tools }), controller = new Controller({ id: randomUUID(), agent });
    await controller.initialize();
    try {
      const session = await controller.createSession(), thread = await session.thread.create();
      const { streamId } = await session.followUp("question");
      const waiting = () => vi.waitFor(() => { expect(session.state.get().status).toBe("suspended"); return session.state.get().interrupt!; });
      const first = await waiting();
      await expect(session.resume({ interrupt: first as never, value: { a: "bad" } })).rejects.toMatchObject({ code: "InvalidData" });
      await session.resume({ interrupt: first as never, value: { a: 1 } });
      await vi.waitFor(() => expect(session.state.get().interrupt?.id).not.toBe(first.id));
      await waiting();
      await session.abort({ reason: "stop" });
      expect(await thread.getStream(streamId)).toMatchObject({ status: "cancelled", reason: "stop" });
      expect(calls.ran).toBe(1);
    } finally {
      await controller.dispose();
    }
  });

  /** A Controller whose storage answers late, with a Session or a direct run that waits for an answer. */
  async function slowly(kind: "session" | "agent", settled: boolean, plugins: Plugin[] = []) {
    const backend = createMemoryBackend(), { calls, tools } = counted();
    const agent = new Agent({ id: randomUUID(), model: new MockModel([ASK, { text: "done" }, { text: "done" }]), tools });
    const late = <T extends object>(port: T, name: keyof T, ms: number) => {
      const run = (port[name] as (...args: unknown[]) => Promise<unknown>).bind(port);
      port[name] = (async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        return run(...args);
      }) as T[keyof T];
    };
    backend.close = async () => { }; // Still readable after the Controller is disposed.
    late(backend.ownership, "release", 20);
    late(backend.commits, "commit", 2);
    const controller = new Controller({
      id: randomUUID(), agent, plugins: [
        { id: "slow", setup(beavory) { beavory.storage.register(backend); } }, ...plugins,
      ]
    });
    await controller.initialize();
    const session = kind === "session" ? await controller.createSession() : undefined;
    let threadId: string, streamId: string;
    if (session) {
      threadId = (await session.thread.create()).id;
      const suspended = new Promise<void>((resolve) => { session.subscribe(streamEvents.suspended, () => resolve()); });
      ({ streamId } = await session.followUp("question"));
      await suspended;
      if (settled) await new Promise((resolve) => setTimeout(resolve, 60));
    } else {
      ({ threadId, streamId } = await agent.generate("question"));
    }
    const abort = (reason: string) => session ? session.abort({ reason }) : agent.abort(streamId, { reason });
    return { agent, backend, controller, session, calls, threadId, streamId, abort, stored: () => backend.executions.get("streams", streamId, { threadId }) };
  }

  it("cancels a Session's execution as soon as it is suspended, before it let go of its Thread", async () => {
    const { controller, abort, stored } = await slowly("session", false);
    try {
      await abort("stop");
      expect(await stored()).toMatchObject({ status: "cancelled", reason: "stop" });
    } finally {
      await controller.dispose();
    }
  });

  it.each(["session", "agent"] as const)("shares one cancel between aborts of the same waiting execution (%s)", async (kind) => {
    for (const ms of [0, 1, 5, 10, 20]) {
      const { backend, controller, session, threadId, abort, stored } = await slowly(kind, true);
      try {
        const first = abort("first");
        if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
        const second = abort("second");
        await second;
        expect([ms, await stored()]).toMatchObject([ms, { status: "cancelled", reason: "first" }]);
        // The Thread is free once an abort resolves.
        if (session) {
          await session.followUp("next");
          await vi.waitFor(() => expect(session.state.get().status).toBe("completed"));
        } else await backend.ownership.acquire({ threadId, ownerToken: "next", ttlMs: 1000 });
        await first;
      } finally {
        await controller.dispose();
      }
    }
  });

  it("finishes the cancel a stream.suspended hook asked of the Session before the Controller is disposed", async () => {
    for (let turns = 0; turns <= 60; turns++) {
      const backend = createMemoryBackend(), agent = agentWithAsk();
      // Still readable after the Controller is disposed.
      backend.close = async () => { };
      let session!: Awaited<ReturnType<Controller["createSession"]>>, aborted = Promise.withResolvers<void>();
      const controller = new Controller({
        id: randomUUID(), agent, plugins: [
          { id: "kept", setup(beavory) { beavory.storage.register(backend); } },
          onSuspended(() => { void session.abort({ reason: "stop" }).then(aborted.resolve, aborted.reject); }),
        ]
      });
      await controller.initialize();
      session = await controller.createSession();
      const thread = await session.thread.create(), { streamId } = await session.followUp("question");
      await aborted.promise;
      for (let turn = 0; turn < turns; turn++) await null;
      await controller.dispose();
      expect([turns, await backend.executions.get("streams", streamId, { threadId: thread.id })]).toMatchObject([turns, { status: "cancelled", reason: "stop" }]);
    }
  });

  it.each(["session", "agent", "failing release", "running", "resumed"] as const)("ends another Session's execution that began while an earlier cancel's release was still unanswered (%s)", async (kind) => {
    const backend = createMemoryBackend(), { tools } = counted(), direct = kind === "agent" || kind === "resumed";
    // A hook that is still running while the other abort arrives.
    let slowly = false;
    const slow: Plugin = { id: "slow-hook", setup(beavory) { beavory.hook("turn.start", async () => { if (slowly) await new Promise((resolve) => setTimeout(resolve, 100)); }); } };
    const agent = new Agent({ id: randomUUID(), tools, model: new MockModel(direct ? [ASK, { error: new Error("down") }, ASK, { text: "unused" }] : [ASK, ASK]) });
    const controller = new Controller({ id: randomUUID(), agent, plugins: [{ id: "kept", setup(beavory) { beavory.storage.register(backend); } }, slow] });
    await controller.initialize();
    try {
      const first = await controller.createSession(), second = await controller.createSession();
      let threadId: string, abortFirst: () => Promise<void>;
      if (!direct) {
        threadId = (await first.thread.create()).id;
        await first.followUp("one");
        await vi.waitFor(() => expect(first.state.get().status).toBe("suspended"));
        abortFirst = () => first.abort({ reason: "first" });
      } else {
        const waiting = await agent.generate("one");
        threadId = waiting.threadId;
        abortFirst = () => agent.abort(waiting.streamId, { reason: "first" });
      }
      // The lease is free at once, but the first answer to a release takes long.
      const release = backend.ownership.release.bind(backend.ownership), answered = Promise.withResolvers<void>(), freed = Promise.withResolvers<void>();
      let late = true;
      backend.ownership.release = async (lease) => {
        const slow = late;
        late = false;
        await release(lease);
        if (!slow) return;
        freed.resolve();
        await answered.promise;
        if (kind === "failing release") throw new Error("lost answer");
      };
      const earlier = abortFirst().catch(() => undefined);
      await freed.promise;
      await second.thread.switch(threadId);
      slowly = kind === "running";
      const { streamId } = await second.followUp("two");
      await vi.waitFor(() => expect(second.state.get().status).toBe(slowly ? "running" : direct ? "failed" : "suspended"));
      if (slowly) await vi.waitFor(async () => expect((await backend.threads.get(threadId))!.activeStreamId).toBe(streamId));
      // The Agent continues what the Session left failed: the execution is its own from then on.
      if (direct) expect(await agent.generate({ recover: { threadId, streamId } })).toMatchObject({ status: "suspended", streamId });
      let resumed: Promise<unknown> | undefined;
      if (kind === "resumed") resumed = agent.generate(answer({ id: (await controller.queries.snapshot(threadId)).execution!.pendingInterruptId!, threadId } as never));
      const abort = () => direct ? agent.abort(streamId, { reason: "second" }) : (slowly ? first : second).abort({ reason: "second" });
      const aborting = Promise.all([abort(), abort()]);
      setTimeout(answered.resolve, 20);
      await aborting;
      if (slowly) await vi.waitFor(() => expect(second.state.get().status).toBe("cancelled"));
      expect(await backend.executions.get("streams", streamId, { threadId })).toMatchObject({ status: "cancelled", ...(slowly ? {} : { reason: "second" }) });
      if (resumed) expect(await resumed).toMatchObject({ status: "cancelled", reason: "second" });
      await earlier;
    } finally {
      await controller.dispose();
    }
  });

  it("a recovery that fails before its admission leaves nothing to abort", async () => {
    const backend = createMemoryBackend(), agent = new Agent({ id: randomUUID(), model: new MockModel([{ error: new Error("down") }, { text: "unused" }]) });
    const controller = new Controller({ id: randomUUID(), agent, plugins: [{ id: "kept", setup(beavory) { beavory.storage.register(backend); } }] });
    await controller.initialize();
    try {
      const { threadId, streamId } = await agent.generate("question");
      const commit = backend.commits.commit;
      backend.commits.commit = async () => { throw new Error("database down"); };
      await expect(agent.generate({ recover: { threadId, streamId } })).rejects.toThrow();
      backend.commits.commit = commit;
      expect(findSignalTarget(agent, { streamId })).toBeUndefined();
      await expect(agent.abort(streamId)).rejects.toMatchObject({ code: "AlreadyTerminal" });
    } finally {
      await controller.dispose();
    }
  });

  it("the first reason wins between two aborts of a handle that is suspending", async () => {
    for (const mode of ["standalone", "controller"] as const)
      for (let turns = 0; turns <= 12; turns++) {
        const agent = agentWithAsk(), reasons: unknown[] = [];
        const controller = mode === "controller" ? new Controller({ id: randomUUID(), agent }) : undefined;
        await controller?.initialize();
        const running = agent.stream("question");
        for await (const event of running)
          if (event.type === "stream.suspended") {
            const { commits } = (controller ?? standaloneFor(agent, running.threadId)!).backend, commit = commits.commit;
            commits.commit = (batch, lease) => {
              for (const record of batch.records) if (record.kind === "streams") reasons.push((record.data as { reason: unknown }).reason);
              return commit(batch, lease);
            };
            running.abort("first");
            for (let turn = 0; turn < turns; turn++) await null;
            running.abort("second");
          }
        await vi.waitFor(() => expect(reasons).toHaveLength(1));
        expect([mode, turns, ...reasons]).toEqual([mode, turns, "first"]);
        await (controller?.dispose() ?? agent.shutdown());
      }
  });

  it("keeps no result of earlier Session aborts", async () => {
    const controller = new Controller({ id: randomUUID(), agent: agentWithAsk() });
    await controller.initialize();
    try {
      const session = await controller.createSession();
      await session.thread.create();
      await session.abort();
      await vi.waitFor(() => expect((session as unknown as { aborting: Map<string, unknown> }).aborting.size).toBe(0));
    } finally {
      await controller.dispose();
    }
  });

  it.each(["controller", "standalone"] as const)("agent.abort() of a suspending execution rejects when its cancel cannot be stored (%s)", async (mode) => {
    for (let turns = 0; turns <= 12; turns++) {
      const agent = agentWithAsk(), backend = createMemoryBackend();
      const controller = mode === "controller" ? new Controller({ id: randomUUID(), agent, plugins: [{ id: "kept", setup(beavory) { beavory.storage.register(backend); } }] }) : undefined;
      await controller?.initialize();
      const running = agent.stream("question");
      let aborting: Promise<string> | undefined, commits = backend.commits;
      for await (const event of running) {
        if (event.type !== "stream.suspended") continue;
        commits = controller ? backend.commits : standaloneFor(agent, running.threadId)!.backend.commits;
        const commit = commits.commit;
        commits.commit = async () => { throw new Error("database down"); };
        for (let turn = 0; turn < turns; turn++) await null;
        aborting = agent.abort(running.id!, { reason: "stop" }).then(() => "resolved", () => "rejected");
        expect([turns, await aborting]).toEqual([turns, "rejected"]);
        commits.commit = commit;
      }
      expect(aborting).toBeDefined();
      await agent.abort(running.id!, { reason: "stop" });
      if (controller) expect(await backend.executions.get("streams", running.id!, { threadId: running.threadId })).toMatchObject({ status: "cancelled" });
      await (controller?.dispose() ?? agent.shutdown());
    }
  });

  it.each(["session", "agent"] as const)("an abort awaited in a hook of a failed execution's recovery ends it (%s)", async (kind) => {
    for (const event of ["checkpoint.committed", "stream.resumed"] as const) {
      let armed = false, seen = "not called", abort!: () => Promise<void>;
      const agent = new Agent({ id: randomUUID(), model: new MockModel([{ error: new Error("down") }, { text: "unused" }]) });
      const controller = new Controller({
        id: randomUUID(), agent, plugins: [{
          id: "aborts",
          setup(beavory) {
            beavory.hook(event, async () => {
              if (!armed) return;
              armed = false;
              seen = await Promise.race([abort().then(() => "resolved", (error) => error.code), new Promise<string>((resolve) => setTimeout(resolve, 500, "pending"))]);
            });
          },
        }]
      });
      await controller.initialize();
      try {
        let threadId: string, streamId: string;
        if (kind === "session") {
          const session = await controller.createSession();
          threadId = (await session.thread.create()).id;
          ({ streamId } = await session.followUp("question"));
          await vi.waitFor(() => expect(session.state.get().status).toBe("failed"));
          abort = () => session.abort({ reason: "stop" });
          armed = true;
          await session.recover({ streamId });
        } else {
          ({ threadId, streamId } = await agent.generate("question"));
          abort = () => agent.abort(streamId, { reason: "stop" });
          armed = true;
          expect(await agent.generate({ recover: { threadId, streamId } })).toMatchObject({ status: "cancelled", reason: "stop" });
        }
        await vi.waitFor(async () => expect(await controller.queries.getRecord("streams", threadId, streamId)).toMatchObject({ status: "cancelled", reason: "stop" }));
        expect([event, seen]).toEqual([event, "resolved"]);
      } finally {
        await controller.dispose();
      }
    }
  });

  it("the first reason wins between aborts of a running execution", async () => {
    for (const mode of ["standalone", "controller", "session"] as const) {
      const ways = mode === "session" ? ["signal", "session"] : ["signal", "handle", "agent"];
      for (const [one, two] of ways.flatMap((a) => ways.map((b) => [a, b] as const))) {
        const signal = new AbortController(), started = Promise.withResolvers<void>();
        const wait = createTool({ name: "wait", description: "wait", inputSchema: z.object({}), execute: async (_input, context) => { started.resolve(); await new Promise((resolve) => context.signal.addEventListener("abort", resolve)); return "ok"; } });
        const agent: Agent<any, any, any> = new Agent({ id: randomUUID(), tools: { wait }, model: new MockModel([{ toolCalls: [{ name: "wait", input: {} }] }]) });
        const controller = mode === "standalone" ? undefined : new Controller({ id: randomUUID(), agent });
        await controller?.initialize();
        const session = mode === "session" ? await controller!.createSession() : undefined;
        await session?.thread.create();
        const reasons: unknown[] = [];
        session?.subscribe(streamEvents.end, ({ payload }) => { reasons.push(payload.reason); });
        const running = session ? undefined : agent.stream("question", { signal: signal.signal });
        const reading = running && (async () => { for await (const event of running) if (event.type === "stream.end") reasons.push(event.payload.reason); })();
        await session?.followUp("question", { signal: signal.signal });
        await started.promise;
        const abort = (way: string, reason: string) => way === "signal" ? signal.abort(reason) : way === "handle" ? running!.abort(reason)
          : way === "agent" ? agent.abort(running!.id!, { reason }) : session!.abort({ reason });
        await Promise.all([abort(one, "first"), abort(two, "second")]);
        await reading;
        if (session) await vi.waitFor(() => expect(session.state.get().status).toBe("cancelled"));
        expect([mode, one, two, ...reasons]).toEqual([mode, one, two, "first"]);
        await (controller?.dispose() ?? agent.shutdown());
      }
    }
  });

  it.each(["stream.cancel", "checkpoint.committed", "state.changed", "stream.end"] as const)("a %s hook of a waiting cancel can await dispose()", async (event) => {
    for (const kind of ["session", "agent"] as const)
      for (const what of ["controller", "agent"] as const) {
        let dispose: (() => Promise<void>) | undefined, seen = "not called";
        const run = await slowly(kind, true, [{
          id: "disposes",
          setup(beavory) {
            beavory.hook(event, async () => {
              const once = dispose;
              dispose = undefined;
              if (once) seen = await Promise.race([once().then(() => "resolved", (error) => error.code), new Promise<string>((resolve) => setTimeout(resolve, 500, "pending"))]);
            });
          },
        }]);
        dispose = () => what === "controller" ? run.controller.dispose() : run.agent.shutdown();
        await run.abort("stop").catch(() => undefined);
        expect([kind, what, seen]).toEqual([kind, what, "resolved"]);
        await run.controller.dispose();
      }
  });

  it("shares the cancel in progress with an abort that finds a refused resume waiting behind it", async () => {
    const { backend, controller, agent, threadId, abort, stored } = await slowly("agent", true);
    try {
      const interrupt = { id: (await controller.queries.snapshot(threadId)).execution!.pendingInterruptId!, threadId };
      // The resume is refused only after the cancel has ended.
      const get = backend.executions.get.bind(backend.executions);
      backend.executions.get = (async (...args: Parameters<typeof get>) => {
        if (args[0] === "interrupts") await new Promise((resolve) => setTimeout(resolve, 150));
        return get(...args);
      }) as typeof get;
      const first = abort("first");
      const refused = agent.generate(answer(interrupt)).catch((error) => error.code);
      await expect(Promise.all([first, abort("second")])).resolves.toBeDefined();
      expect(await stored()).toMatchObject({ status: "cancelled", reason: "first" });
      expect(["AlreadyResumed", "OwnerActive"]).toContain(await refused);
    } finally {
      await controller.dispose();
    }
  });

  it.each(["session", "agent"] as const)("shutdown waits for the cancel of an abort nobody awaits (%s)", async (kind) => {
    const { controller, abort, stored } = await slowly(kind, true);
    const aborting = abort("stop"), disposing = controller.dispose();
    await aborting;
    await disposing;
    expect(await stored()).toMatchObject({ status: "cancelled", reason: "stop" });
  });

  it("shutdown waits for a cancel that starts once the execution it found running is suspended", async () => {
    const backend = createMemoryBackend(), agent = agentWithAsk(), suspended = Promise.withResolvers<string>();
    backend.close = async () => { };
    const commit = backend.commits.commit.bind(backend.commits);
    const controller = new Controller({
      id: randomUUID(), agent, plugins: [
        { id: "kept", setup(beavory) { beavory.storage.register(backend); } },
        onSuspended(({ streamId }) => { suspended.resolve(streamId); }),
      ]
    });
    await controller.initialize();
    const running = agent.stream("question");
    const streamId = await suspended.promise;
    backend.commits.commit = (async (...args: Parameters<typeof commit>) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return commit(...args);
    }) as typeof commit;
    running.abort("stop");
    await controller.dispose();
    expect(await backend.executions.get("streams", streamId, { threadId: running.threadId })).toMatchObject({ status: "cancelled", reason: "stop" });
  });

  it("a Session's dispose() waits for an abort nobody awaits, so its observers see the end", async () => {
    const run = await slowly("session", true), seen: string[] = [];
    try {
      run.session!.subscribe((event) => { seen.push(event.type); });
      const aborting = run.abort("stop");
      await run.session!.dispose();
      await aborting;
      expect(seen).toContain("stream.end");
      expect(seen.indexOf("session.closed")).toBeGreaterThan(seen.indexOf("stream.end"));
    } finally {
      await run.controller.dispose();
    }
  });

  it("a Session's dispose() waits for the abort its hook asked for", async () => {
    const seen: string[] = [], disposed = Promise.withResolvers<void>();
    let session!: Awaited<ReturnType<Controller["createSession"]>>;
    const controller = new Controller({
      id: randomUUID(), agent: agentWithAsk(), plugins: [
        onSuspended(() => { void session.abort({ reason: "stop" }); }),
      ]
    });
    await controller.initialize();
    try {
      session = await controller.createSession();
      await session.thread.create();
      session.subscribe((event) => {
        seen.push(event.type);
        if (event.type === "stream.suspended") session.dispose().then(disposed.resolve, disposed.reject);
      });
      await session.followUp("question");
      await disposed.promise;
      expect(seen).toContain("stream.end");
      expect(seen.indexOf("session.closed")).toBeGreaterThan(seen.indexOf("stream.end"));
    } finally {
      await controller.dispose();
    }
  });

  it.each(["stream.cancel", "state.changed", "checkpoint.committed"] as const)("a %s hook of a waiting cancel can await another abort of it", async (event) => {
    for (const kind of ["session", "agent"] as const) {
      let abort: ((reason: string) => Promise<void>) | undefined, seen: string | undefined;
      const run = await slowly(kind, true, [{
        id: "again",
        setup(beavory) {
          beavory.hook(event, async () => {
            const once = abort;
            abort = undefined;
            if (once) seen = await Promise.race([once("again").then(() => "resolved", (error) => error.code), new Promise<string>((resolve) => setTimeout(resolve, 500, "pending"))]);
          });
        },
      }]);
      try {
        abort = run.abort;
        await run.abort("stop");
        expect([kind, seen]).toEqual([kind, "resolved"]);
        expect(await run.stored()).toMatchObject({ status: "cancelled", reason: "stop" });
      } finally {
        await run.controller.dispose();
      }
    }
  });

  it("refuses a standalone resume while the execution is being cancelled", async () => {
    const codes = new Set<string>();
    for (let turns = 0; turns <= 30; turns++) {
      const { calls, tools } = counted(), { agent, dispose } = await start("standalone", [ASK, { text: "unused" }], { tools });
      try {
        const { streamId, threadId, interrupt } = await agent.generate("question") as { streamId: string; threadId: string; interrupt: { id: string } | null };
        const aborting = agent.abort(streamId, { reason: "stop" });
        for (let turn = 0; turn < turns; turn++) await null;
        codes.add(await agent.generate(answer({ ...interrupt!, threadId } as never)).then((outcome) => outcome.status, (error) => error.code));
        await aborting;
        expect(calls.ran).toBe(0);
      } finally {
        await dispose();
      }
    }
    expect([...codes].filter((code) => code !== "Cancelled" && code !== "ThreadNotFound")).toEqual([]);
  });

  it("an abort awaited from one of two hooks that run at once does not deadlock when the other ends first", async () => {
    let seen = "not called", calls = 0, streamId = "";
    const { tools } = counted();
    const quick = Object.fromEntries(["a", "b"].map((name) => [name, createTool({ name, description: name, inputSchema: z.object({}), execute: () => name })]));
    const agent: Agent<any, any, any> = new Agent({ id: randomUUID(), tools: { ...tools, ...quick }, model: new MockModel([{ toolCalls: [{ name: "a", input: {} }, { name: "b", input: {} }] }, { text: "done" }]) });
    const controller = new Controller({
      id: randomUUID(), agent, plugins: [{
        id: "two",
        setup(beavory) {
          beavory.hook("tool.start", async (event) => {
            streamId = event.streamId!;
            if (++calls === 1) return new Promise<void>((resolve) => setTimeout(resolve, 5));
            await new Promise((resolve) => setTimeout(resolve, 20));
            seen = await Promise.race([agent.abort(streamId, { reason: "stop" }).then(() => "resolved"), new Promise<string>((resolve) => setTimeout(resolve, 500, "pending"))]);
          });
        },
      }]
    });
    await controller.initialize();
    try {
      expect(await agent.generate("both")).toMatchObject({ status: "cancelled", reason: "stop" });
      expect([calls, seen]).toEqual([2, "resolved"]);
    } finally {
      await controller.dispose();
    }
  });

  it("lets a stream.cancel hook of a waiting Session's cancel await its dispose()", async () => {
    let disposing: Promise<void> | undefined;
    const run = await slowly("session", true, [{
      id: "disposes",
      setup(beavory) { beavory.hook("stream.cancel", async () => { await (disposing = run.session!.dispose()); }); },
    }]);
    try {
      await run.abort("stop");
      await disposing;
      expect(run.session!.isDisposed()).toBe(true);
      expect(await run.stored()).toMatchObject({ status: "cancelled", reason: "stop" });
    } finally {
      await run.controller.dispose();
    }
  });

  it.each(["session", "agent"] as const)("does not deadlock when a checkpoint.committed hook of a resume awaits the abort (%s)", async (kind) => {
    let abort: ((reason: string) => Promise<void>) | undefined, seen = "not called";
    const run = await slowly(kind, true, [{
      id: "aborts",
      setup(beavory) {
        beavory.hook("checkpoint.committed", async () => {
          const once = abort;
          abort = undefined;
          if (once) seen = await Promise.race([once("stop").then(() => "resolved"), new Promise<string>((resolve) => setTimeout(resolve, 1000, "pending"))]);
        });
      },
    }]);
    try {
      const snapshot = await run.controller.queries.snapshot(run.threadId), interrupt = { id: snapshot.execution!.pendingInterruptId!, threadId: run.threadId };
      abort = run.abort;
      if (run.session) await run.session.resume({ interrupt: { id: interrupt.id } as never, value: { a: 1 } });
      else await run.agent.generate(answer(interrupt));
      await vi.waitFor(async () => expect(await run.stored()).toMatchObject({ status: "cancelled", reason: "stop" }));
      expect(seen).toBe("resolved");
      expect(run.calls.ran).toBe(0);
    } finally {
      await run.controller.dispose();
    }
  });

  it("refuses a Session abort whose reason cannot be stored", async () => {
    const agent = agentWithAsk(), controller = new Controller({ id: randomUUID(), agent });
    await controller.initialize();
    try {
      const session = await controller.createSession();
      await session.thread.create();
      await session.followUp("question");
      await expect(session.abort({ reason: NUL })).rejects.toMatchObject({ code: "InvalidData" });
      await vi.waitFor(() => expect(session.state.get().status).toBe("suspended"));
    } finally {
      await controller.dispose();
    }
    expect(agent["reservedStreamIds"].size).toBe(0);
  });

  it.each(BOTH)("records Cancelled when a shutdown lands as the model is asked (%s)", async (mode) => {
    // The request is prepared here, right before the engine looks at its signal.
    const model = new MockModel([{ text: "unused" }]);
    let shutdown: Promise<void> | undefined;
    const { agent, dispose } = await start(mode, [], { model, instructions: buildInstruction([]) });
    const requests = (model as ModelAdapter).stream.bind(model);
    (model as ModelAdapter).stream = (...args) => { shutdown = agent.shutdown(); return requests(...args); };
    try {
      const { status, reason, error } = await agent.generate("question");
      expect({ status, reason, code: error?.code }).toEqual({ status: "cancelled", reason: "Cancelled", code: "Cancelled" });
      await shutdown;
    } finally {
      await dispose();
    }
  });
});

it.each(["standalone", "controller"] as const)("names the last stored checkpoint to a consumer that is too slow (%s)", async (mode) => {
  let stored: string[] = [];
  const look = createTool({
    name: "look", description: "Look", inputSchema: z.object({}),
    execute: async (_input, { threadId }) => {
      const { queries } = standaloneFor(agent, threadId) ?? agent["controller"]!;
      stored = (await queries.backend.checkpoints.list(threadId)).map((checkpoint) => checkpoint.id);
      return "ok";
    },
  });
  const { agent, dispose } = await start(mode, [{ text: "x".repeat(9 * 1024 * 1024) }, { text: "unused" }].map((script, index) =>
    index ? script : { ...script, toolCalls: [{ name: "look", input: {} }] }), { tools: { look } });
  try {
    const stream = agent.stream("question");
    await vi.waitFor(() => expect(stored).not.toEqual([]), { timeout: 5000 });
    const events = await drain(stream);
    const error = events.find((event) => event.type === streamEvents.error)!;
    expect(error.payload).toMatchObject({ target: "consumer", error: { code: "ConsumerTooSlow" } });
    expect(stored).toContain((error.payload as { lastKnownCheckpointId: string }).lastKnownCheckpointId);
  } finally {
    await dispose();
  }
});
