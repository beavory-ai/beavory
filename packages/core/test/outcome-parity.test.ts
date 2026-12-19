import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  Agent,
  AssistantMessage,
  Controller,
  MessageCodec,
  defineTool,
  errorFromInfo,
  model as modelEvents,
  normalizeUsage,
  stateChanged,
  stream as streamEvents,
  type AgentOptions,
  type ModelSelection,
  type Plugin,
  type Stream,
  type StreamEvent,
} from "../src/index.js";
import { ScriptedProvider, type ModelScript } from "../src/testing/scripted-provider.js";

const OUTCOME_FIELDS = ["status", "reason", "usage", "interrupt", "error"] as const;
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

const ask = defineTool({
  name: "ask",
  description: "Ask",
  inputSchema: z.object({}),
  responseSchema: z.object({ a: z.number() }),
  execute: (_input, context) => context.suspend({ q: 1 }),
  resume: (value) => JSON.stringify(value),
});
const echo = defineTool({
  name: "echo",
  description: "Echo",
  inputSchema: z.object({}),
  execute: () => "echoed",
});
function call(name: string, usage?: ModelScript["usage"]): ModelScript {
  return {
    response: {
      message: MessageCodec.encode(
        new AssistantMessage([{ type: "tool-call", name, toolCallId: "call", arguments: {} }]),
      ),
    },
    ...(usage ? { usage } : {}),
  };
}
const stopPlugin: Plugin = {
  id: "stop",
  setup(tessar) {
    tessar.hook(streamEvents.before, () => ({ decision: "stop", reason: "policy" }));
  },
};

type Mode = "standalone" | "controller";
type Outcome = "completed" | "stopped" | "suspended";
async function start(
  mode: Mode,
  scripts: ModelScript[],
  options: Partial<AgentOptions<ModelSelection>> = {},
  plugins: Plugin[] = [],
) {
  const agent = new Agent({ id: randomUUID(), model: new ScriptedProvider(scripts), tools: { ask, echo }, ...options });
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

  it("a resumed viewer's usage includes attempts before the suspension", async () => {
    const { agent, dispose } = await start(mode, [
      call("ask", { inputTokens: 3 }),
      { text: "done", usage: { inputTokens: 4 } },
    ]);
    try {
      const suspended = await agent.generate("question");
      expect(suspended.usage.metrics.inputTokens.knownTotal).toBe(3);
      const events = await collect(agent.resume({
        threadId: suspended.threadId,
        interruptId: suspended.interrupt!.id,
        value: { a: 1 },
      }));
      const firstUsage = events.findIndex((event) => event.type === modelEvents.usage);
      expect(states(events.slice(firstUsage))[0]!.usage.metrics.inputTokens.knownTotal).toBe(7);
      expect(lastEnd(events).payload).toMatchObject({ status: "completed", streamId: suspended.streamId });
      expectStateMirrors(events);
    } finally {
      await dispose();
    }
  });
});
