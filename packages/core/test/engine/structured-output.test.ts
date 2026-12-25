import { expect, it, vi } from "vitest";
import { z } from "zod";
import { MockRuntime } from "../../src/testing/mock-runtime.js";
import { Agent } from "../../src/agent.js";
import { Controller } from "../../src/controller.js";
import { BeavoryError } from "../../src/errors.js";
import { AssistantMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import type { ModelAdapter } from "../../src/models/contract.js";
import type { RuntimeState } from "../../src/runtime-state.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import { getThread } from "../../src/state/thread-operations.js";
import { createTool } from "../../src/tools/tool.js";
import { InputDecision, context as contextHooks, input as inputHooks, stream as streamHooks, turn as turnHooks, type StreamOutcome } from "../../src/events/type.js";
import { MockModel } from "../../src/testing/mock-model.js";
import type { Plugin } from "../../src/plugins/context.js";
import { outputRepairMessage, parseFinalOutput } from "../../src/engine/output.js";

const schema = z.object({ answer: z.string(), n: z.number().default(1) });
// The model writes what the schema parses, so the provider gets the schema's input side.
const rendered = (value: z.ZodType) => z.toJSONSchema(value, { io: "input" });
const toolCall = (toolName: string) => ({
  response: {
    message: MessageCodec.encode(
      new AssistantMessage([{ type: "tool-call", toolName, toolCallId: "call-0", arguments: {} }]),
    ),
  },
});
const ask = createTool({
  name: "ask",
  description: "Ask",
  inputSchema: z.object({}),
  payloadSchema: z.json(),
  responseSchema: z.json(),
  execute: (_input, context) => context.suspend("question"),
});
const REPAIR_KEY = "beavoryOutputRepair";
const isRepair = (message: { role: string; metadata?: Record<string, unknown> }) =>
  message.role === "user" && message.metadata?.[REPAIR_KEY] === true;
const textOf = (message: { content: readonly { type: string; text?: string }[] }) =>
  message.content.map((part) => part.text ?? "").join("");
const noop = createTool({ name: "noop", description: "Noop", inputSchema: z.object({}), execute: () => "done" });

it("sends the JSON Schema to the provider", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: '{"answer":"hi"}' }] });
  try {
    await h.agent.generate("hi", { outputSchema: schema });
    expect(h.provider.calls[0]!.output).toEqual({ name: "output", jsonSchema: rendered(schema) });
    expect(h.provider.calls[0]!.output).not.toHaveProperty("strict");
  } finally { await h.dispose(); }
  const plain = await MockRuntime.create({ modelScripts: [{ text: "x" }] });
  try {
    await plain.agent.generate("hi");
    expect(plain.provider.calls[0]).not.toHaveProperty("output");
  } finally { await plain.dispose(); }
});

/** Runs `run` and counts the default messages Zod builds from its locale: one per issue that has no message of its own. */
function countLocaleMessages<T>(run: () => T): [T, number] {
  const localeError = vi.spyOn(z.config(), "localeError");
  try { return [run(), localeError.mock.calls.length]; }
  finally { localeError.mockRestore(); }
}

it("checks a failing answer without a message per issue and lists a bounded number of issues", () => {
  // Zod's default message for a failed enum joins every value, once per failing element.
  const values = Array.from({ length: 1000 }, (_, i) => String(i).padEnd(40, "v")) as [string, ...string[]];
  const schema = z.object({ r: z.array(z.enum(values)) });
  const [parsed, built] = countLocaleMessages(() => parseFinalOutput(schema, JSON.stringify({ r: Array(5000).fill(0) }), false));
  expect(built).toBe(0);
  const issues = "issues" in parsed ? parsed.issues : [];
  expect(issues).toHaveLength(21);
  // A listed issue names the first 10 allowed values, each cut short.
  const named = values.slice(0, 10).map(value => JSON.stringify(value.slice(0, 32) + "…")).join(", ");
  expect(issues[0]).toBe(`r.0: expected one of ${named}, …`);
  expect(issues.at(-1)).toBe("…and 4980 more");
  const text = textOf(outputRepairMessage(issues));
  expect(text).toContain("- …and 4980 more");
  expect(text.length).toBeLessThan(10_000);
  expect(parseFinalOutput(z.object({ r: z.enum(["a", "b"]) }), JSON.stringify({ r: 0 }), false)).toEqual({ issues: ['r: expected one of "a", "b"'] });
});

it("fails with InvalidData and a bounded issue list when an inner array has too many failing elements for Zod", async () => {
  // Zod spreads an inner array's issues into a call, which overflows the stack from about 150k elements.
  const grid = z.array(z.array(z.number()));
  const text = JSON.stringify({ value: [Array(150_000).fill("x")] });
  expect(parseFinalOutput(grid, text, true)).toEqual({ issues: ["answer: too many values fail the schema"] });
  // Any other RangeError, such as a transform's, still fails the output as a schema error.
  const dated = z.object({ at: z.string().transform((value) => new Date(value).toISOString()) });
  expect(() => parseFinalOutput(dated, JSON.stringify({ at: "not a date" }), false)).toThrow(new RangeError("Invalid time value"));
  // A transform that throws a value whose prototype cannot be read (a revoked Proxy) rethrows that value itself.
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();
  const hostile = z.object({ at: z.string().transform(() => { throw revoked; }) });
  let thrown: unknown;
  try { parseFinalOutput(hostile, JSON.stringify({ at: "x" }), false); } catch (error) { thrown = error; }
  expect(thrown === revoked).toBe(true);
  const h = await MockRuntime.create({ modelScripts: [{ text }] });
  try {
    const outcome = await h.agent.generate("hi", { outputSchema: grid, limits: { outputRetries: 0 } });
    expect(outcome).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "output", issues: ["answer: too many values fail the schema"] } } });
  } finally { await h.dispose(); }
});

it("stores the parsed output on completion", async () => {
  const deltas = ['{"answer":', '"hi"}'];
  const h = await MockRuntime.create({ modelScripts: [{ text: deltas }, { text: deltas }] });
  const expected = { answer: "hi", n: 1 };
  try {
    let last: RuntimeState | undefined;
    let end: StreamOutcome | undefined;
    let deltaCount = 0;
    for await (const event of h.agent.stream("hi", { outputSchema: schema })) {
      if (event.type === "text.delta") deltaCount++;
      if (event.type === "state.changed") last = event.payload.state;
      if (event.type === "stream.end") end = event.payload;
    }
    expect(deltaCount).toBe(2);
    expect(end!.output).toEqual(expected);
    expect(last!.output).toEqual(expected);
    const thread = (await getThread(h.controller, end!.threadId))!;
    expect((await thread.getStream(end!.streamId))!.output).toEqual(expected);
    expect((await h.agent.generate("again", { outputSchema: schema })).output).toEqual(expected);
  } finally { await h.dispose(); }
});

it("fails with InvalidData when the final text is not JSON or breaks the schema", async () => {
  const cases = [
    { text: "Sure!", issues: ["answer: expected JSON text"] },
    { text: '{"answer": 1}', issues: ["answer: expected string"] },
  ];
  for (const { text, issues } of cases) {
    const h = await MockRuntime.create({ modelScripts: [{ text }] });
    try {
      const outcome = await h.agent.generate("hi", { outputSchema: schema, limits: { outputRetries: 0 } });
      expect(outcome).toMatchObject({
        status: "failed",
        output: null,
        error: { code: "InvalidData", details: { target: "output", issues } },
      });
      expect(JSON.stringify(outcome.error)).not.toContain("Sure");
      expect(outcome.messages.map((message) => message.role)).toEqual(["assistant"]);
      const records = await h.records(outcome.streamId);
      expect(records.stream).toMatchObject({ status: "failed", output: null });
      expect(records.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    } finally { await h.dispose(); }
  }
});

it("keeps output null unless completed", async () => {
  const h = await MockRuntime.create({
    tools: { ask },
    modelScripts: [toolCall("ask"), { text: '{"answer":"ok"}' }],
  });
  try {
    const suspended = await h.agent.generate("hi", { outputSchema: schema });
    expect(suspended).toMatchObject({ status: "suspended", output: null });
    expect((await h.records(suspended.streamId)).stream.output).toBeNull();
    const resumed = await h.agent.generate({
      resume: { interrupt: { id: suspended.interrupt!.id, threadId: suspended.threadId }, value: "yes" },
    }, { outputSchema: schema });
    expect(resumed).toMatchObject({ status: "completed", output: { answer: "ok", n: 1 } });
  } finally { await h.dispose(); }

  const limited = await MockRuntime.create({
    tools: { noop }, limits: { maxTurns: 1 }, modelScripts: [toolCall("noop")],
  });
  try {
    const stopped = await limited.agent.generate("hi", { outputSchema: schema });
    expect(stopped).toMatchObject({ status: "stopped", reason: "MaxTurns", output: null });
    expect((await limited.records(stopped.streamId)).stream.output).toBeNull();
  } finally { await limited.dispose(); }

  const gated = await MockRuntime.create({
    modelScripts: [{ gate: new Promise<void>(() => { }), text: '{"answer":"late"}' }],
  });
  try {
    const stream = gated.agent.stream("hi", { outputSchema: schema });
    let end: StreamOutcome | undefined;
    let last: RuntimeState | undefined;
    for await (const event of stream) {
      if (event.type === "model.start") stream.abort("stop");
      if (event.type === "state.changed") last = event.payload.state;
      if (event.type === "stream.end") end = event.payload;
    }
    expect(end).toMatchObject({ status: "cancelled", output: null });
    expect(last!.output).toBeNull();
    expect((await gated.records(end!.streamId)).stream.output).toBeNull();
  } finally { await gated.dispose(); }
});

it("rejects at admission when the adapter does not support output", async () => {
  const backend = createMemoryBackend();
  let streamed = 0;
  const adapter: ModelAdapter = {
    ref: { providerId: "plain", modelId: "text-only" },
    validate(request) {
      if (request.output) throw new BeavoryError("UnsupportedOption", "Structured output is not supported");
    },
    async *stream() {
      streamed++;
    },
  };
  const agent = new Agent({ id: "no-output", model: adapter });
  const controller = new Controller({
    id: "no-output-controller",
    agent,
    plugins: [{ id: "storage", setup: (beavory) => beavory.storage.register(backend) }],
  });
  await controller.initialize();
  try {
    await expect(agent.generate("hi", { outputSchema: schema })).rejects.toMatchObject({ code: "UnsupportedOption" });
    expect(streamed).toBe(0);
    expect(await backend.threads.list()).toHaveLength(0);
  } finally { await controller.dispose(); }
});

it("rejects Session followUp before queuing when the adapter does not support output", async () => {
  let streamed = 0;
  const adapter: ModelAdapter = {
    ref: { providerId: "plain", modelId: "text-only" },
    validate(request) {
      if (request.output) throw new BeavoryError("UnsupportedOption", "Structured output is not supported");
    },
    async *stream() {
      streamed++;
    },
  };
  const controller = new Controller({ id: "no-output-session", agent: new Agent({ id: "no-output-session", model: adapter }) });
  await controller.initialize();
  try {
    const session = await controller.createSession();
    await session.thread.create();
    await expect(session.followUp("hi", { outputSchema: schema })).rejects.toMatchObject({ code: "UnsupportedOption" });
    expect(session.followUp.count()).toBe(0);
    expect(session.state.get()).toMatchObject({ status: "idle", error: null });
    expect(streamed).toBe(0);
  } finally { await controller.dispose(); }
});

it("a z.date() output fails at completion", async () => {
  const answer = { text: '{"at":"2026-12-19T00:00:00.000Z"}' };
  const h = await MockRuntime.create({ modelScripts: [answer, answer] });
  try {
    const outcome = await h.agent.generate("hi", { outputSchema: z.object({ at: z.string().transform((value) => new Date(value)) }) });
    expect(outcome).toMatchObject({
      status: "failed",
      output: null,
      error: { code: "InvalidData", details: { target: "output" } },
    });
    // A schema whose output is not JSON is a developer error another answer cannot fix: no repair turn.
    expect(h.provider.calls).toHaveLength(1);
    expect((await h.records(outcome.streamId)).messages.filter(isRepair)).toHaveLength(0);
  } finally { await h.dispose(); }
});

it("rejects an outputSchema that is not a Zod schema", async () => {
  const h = await MockRuntime.create();
  try {
    await expect(h.agent.generate("hi", { outputSchema: {} as never })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    expect(h.provider.calls).toHaveLength(0);
  } finally { await h.dispose(); }
});

it("fails when a context.prepare hook removes or changes output", async () => {
  const transforms = [
    ({ output: _output, ...request }: { output?: unknown }) => request,
    (request: object) => ({ ...request, output: { name: "output", jsonSchema: { type: "string" } } }),
  ];
  for (const transform of transforms) {
    const plugin: Plugin = {
      id: "output-transform",
      setup: (beavory) => beavory.hook(contextHooks.prepare, (event) => transform(event.payload) as never),
    };
    const h = await MockRuntime.create({ plugins: [plugin], modelScripts: [{ text: '{"answer":"hi"}' }] });
    try {
      const outcome = await h.agent.generate("hi", { outputSchema: schema });
      expect(outcome).toMatchObject({ status: "failed", output: null, error: { code: "ModelContextIncompatible" } });
      expect(h.provider.calls).toHaveLength(0);
    } finally { await h.dispose(); }
  }
});

it("parses the output of an input a plugin handles without a model call", async () => {
  const handled = (text: string): Plugin => ({
    id: "handled",
    setup: (beavory) => beavory.hook(inputHooks.prepare, () =>
      InputDecision.handled({ output: [MessageCodec.encode(new AssistantMessage(text))] })),
  });
  const valid = await MockRuntime.create({ plugins: [handled('{"answer":"cached"}')] });
  try {
    expect(await valid.agent.generate("hi", { outputSchema: schema })).toMatchObject({ status: "completed", output: { answer: "cached", n: 1 } });
    expect(valid.provider.calls).toHaveLength(0);
  } finally { await valid.dispose(); }
  const prose = await MockRuntime.create({ plugins: [handled("cached answer")] });
  try {
    expect(await prose.agent.generate("hi", { outputSchema: schema })).toMatchObject({
      status: "failed",
      output: null,
      error: { code: "InvalidData", details: { target: "output" } },
    });
    // The answer came from the plugin, not a model turn: no repair, no model call.
    expect(prose.provider.calls).toHaveLength(0);
  } finally { await prose.dispose(); }
});

/** Every `state.output` a stream publishes, and whether a text delta had arrived before it. */
async function outputsOf(stream: AsyncIterable<{ type: string; payload: unknown }>) {
  const outputs: { output: unknown; afterDelta: boolean }[] = [];
  let afterDelta = false;
  let started: { structuredOutput: string | null } | undefined;
  let end: StreamOutcome | undefined;
  for await (const event of stream) {
    if (event.type === "text.delta") afterDelta = true;
    if (event.type === "stream.started") started = event.payload as typeof started;
    if (event.type === "state.changed") outputs.push({ output: (event.payload as { state: RuntimeState }).state.output, afterDelta });
    if (event.type === "stream.end") end = event.payload as StreamOutcome;
  }
  return { outputs, started, end: end! };
}

it("streams increasing partial output", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: ['{"answer":"h', "el", 'lo","n":', "2}"] }] });
  try {
    const { outputs, started, end } = await outputsOf(h.agent.stream("hi", { outputSchema: schema }));
    expect(started).toMatchObject({ structuredOutput: "object" });
    expect(outputs.filter((value) => !value.afterDelta).every((value) => value.output === null)).toBe(true);
    const changes = outputs.map((value) => value.output).filter((value, index, all) =>
      value !== null && JSON.stringify(value) !== JSON.stringify(all[index - 1]));
    expect(changes).toEqual([{ answer: "h" }, { answer: "hel" }, { answer: "hello" }, { answer: "hello", n: 2 }]);
    expect(end.output).toEqual({ answer: "hello", n: 2 });
    expect(outputs.at(-1)!.output).toEqual({ answer: "hello", n: 2 });
  } finally { await h.dispose(); }
});

it("resets partial output at each primary model.start", async () => {
  const h = await MockRuntime.create({
    tools: { noop },
    modelScripts: [
      { text: ['{"answer":"first"}'], toolCalls: [{ name: "noop", input: {} }] },
      { text: '{"answer":"ok"}' },
    ],
  });
  try {
    let starts = 0;
    const atStart: unknown[] = [];
    let beforeSecond: unknown;
    for await (const event of h.agent.stream("hi", { outputSchema: schema })) {
      if (event.type === "model.start") starts++;
      if (event.type !== "state.changed") continue;
      if (starts === 1) beforeSecond = event.payload.state.output;
      if (starts === 2 && atStart.length === 0) atStart.push(event.payload.state.output);
    }
    expect(beforeSecond).toEqual({ answer: "first" });
    expect(atStart).toEqual([null]);
  } finally { await h.dispose(); }
});

it("keeps partial output null for text that is not a JSON value", async () => {
  for (const text of [["Sure! ", '{"a"'], ["```json\n", '{"answer":"hi"}', "\n```"]]) {
    const h = await MockRuntime.create({ modelScripts: [{ text }] });
    try {
      const { outputs, end } = await outputsOf(h.agent.stream("hi", { outputSchema: schema, limits: { outputRetries: 0 } }));
      expect(outputs.every((value) => value.output === null)).toBe(true);
      expect(end).toMatchObject({
        status: "failed",
        output: null,
        error: { code: "InvalidData", details: { target: "output" } },
      });
    } finally { await h.dispose(); }
  }
});

it("leaves output null without outputSchema", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: ['{"answer":', '"hi"}'] }] });
  try {
    const { outputs, started, end } = await outputsOf(h.agent.stream("hi"));
    expect(started).toMatchObject({ structuredOutput: null });
    expect(outputs.some((value) => value.afterDelta)).toBe(true);
    expect(outputs.every((value) => value.output === null)).toBe(true);
    expect(end).toMatchObject({ status: "completed", output: null });
  } finally { await h.dispose(); }
});

it("rejects a continuation whose output schema changed", async () => {
  const other = z.object({ verdict: z.boolean() });
  const pending = async (h: MockRuntime, id: string, threadId: string) =>
    (await h.backend.executions.get("interrupts", id, { threadId }))!.status;

  // Another schema or none: the interrupt stays pending until the stored schema comes back.
  const h = await MockRuntime.create({ tools: { ask }, modelScripts: [toolCall("ask"), { text: '{"answer":"ok"}' }] });
  try {
    const suspended = await h.agent.generate("hi", { outputSchema: schema });
    const resume = { resume: { interrupt: { id: suspended.interrupt!.id, threadId: suspended.threadId }, value: "yes" } };
    await expect(h.agent.generate(resume, { outputSchema: other })).rejects.toMatchObject({ code: "ResumeIncompatible" });
    await expect(h.agent.generate(resume)).rejects.toMatchObject({ code: "ResumeIncompatible" });
    expect(await pending(h, suspended.interrupt!.id, suspended.threadId)).toBe("pending");
    expect(h.provider.calls).toHaveLength(1);
    expect(await h.agent.generate(resume, { outputSchema: schema })).toMatchObject({ status: "completed", output: { answer: "ok", n: 1 } });
  } finally { await h.dispose(); }

  // Started without a schema, continued with one.
  const plain = await MockRuntime.create({ tools: { ask }, modelScripts: [toolCall("ask")] });
  try {
    const suspended = await plain.agent.generate("hi");
    const interrupt = { id: suspended.interrupt!.id, threadId: suspended.threadId };
    await expect(plain.agent.generate({ resume: { interrupt, value: "yes" } }, { outputSchema: schema }))
      .rejects.toMatchObject({ code: "ResumeIncompatible" });
    expect(await pending(plain, interrupt.id, interrupt.threadId)).toBe("pending");
  } finally { await plain.dispose(); }

  // Recover of a failed stream with another schema or none.
  const failing = await MockRuntime.create({
    modelScripts: [{ error: new BeavoryError("ProviderError", "down") }, { text: '{"answer":"ok"}' }],
  });
  try {
    const failed = await failing.agent.generate("hi", { outputSchema: schema });
    expect(failed.status).toBe("failed");
    const recover = { recover: { threadId: failed.threadId, streamId: failed.streamId } };
    for (const outputSchema of [other, undefined]) {
      await expect(failing.agent.generate(recover, { outputSchema })).rejects.toMatchObject({ code: "ResumeIncompatible" });
      expect(failing.provider.calls).toHaveLength(1);
    }
    // The same schema passes the check and the retry asks the model again.
    expect(await failing.agent.generate(recover, { outputSchema: schema })).toMatchObject({ status: "completed", output: { answer: "ok", n: 1 } });
  } finally { await failing.dispose(); }
});

it("rejects recover of an execution that failed on its output", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: "Sure!" }] });
  try {
    const failed = await h.agent.generate("hi", { outputSchema: schema, limits: { outputRetries: 0 } });
    expect(failed.error).toMatchObject({ code: "InvalidData", details: { target: "output" } });
    const target = { threadId: failed.threadId, streamId: failed.streamId };
    await expect(h.agent.generate({ recover: target }, { outputSchema: schema })).rejects.toMatchObject({
      code: "AlreadyTerminal",
      message: expect.stringContaining("new input"),
    });
    expect(h.provider.calls).toHaveLength(1);
    expect((await h.records(failed.streamId)).stream).toMatchObject({ status: "failed" });
  } finally { await h.dispose(); }
});

it("does not read an outputSchema given to the Agent", async () => {
  const provider = new MockModel([{ text: '{"answer":"hi"}' }]);
  // @ts-expect-error structured output is asked per call
  const agent = new Agent({ id: "agent-output", model: provider, outputSchema: schema });
  const controller = new Controller({
    id: "agent-output-controller",
    agent,
    plugins: [{ id: "storage", setup: (beavory) => beavory.storage.register(createMemoryBackend()) }],
  });
  await controller.initialize();
  try {
    expect(await agent.generate("hi")).toMatchObject({ status: "completed", output: null });
    expect(provider.calls[0]).not.toHaveProperty("output");
  } finally { await controller.dispose(); }
});

it("asks for output per call on one Agent", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: '{"answer":"hi"}' }, { text: '{"answer":"hi"}' }] });
  try {
    expect((await h.agent.generate("extract", { outputSchema: schema })).output).toEqual({ answer: "hi", n: 1 });
    const chat = await h.agent.generate("chat");
    expect(chat).toMatchObject({ status: "completed", output: null });
    expect((await h.records(chat.streamId)).stream.output).toBeNull();
    expect(h.provider.calls[1]).not.toHaveProperty("output");
  } finally { await h.dispose(); }
});

it("asks for output on Session calls and their continuations", async () => {
  const h = await MockRuntime.create({
    tools: { ask },
    modelScripts: [{ text: '{"answer":"hi"}' }, toolCall("ask"), { text: '{"answer":"ok"}' }],
  });
  try {
    const session = await h.controller.createSession();
    await session.thread.create();
    const ended = () => new Promise<StreamOutcome>((resolve) => {
      const off = session.subscribe(streamHooks.end, (event) => { off(); resolve(event.payload); });
    });
    await expect(session.followUp("hi", { outputSchema: {} as never })).rejects.toMatchObject({ code: "InvalidConfiguration" });

    let end = ended();
    await session.followUp("hi", { outputSchema: schema });
    const outcome = await end;
    expect(outcome).toMatchObject({ status: "completed", output: { answer: "hi", n: 1 } });
    expect(h.provider.calls[0]!.output).toEqual({ name: "output", jsonSchema: rendered(schema) });
    expect((await h.records(outcome.streamId)).stream.output).toEqual({ answer: "hi", n: 1 });

    const suspended = new Promise<{ id: string }>((resolve) => {
      const off = session.subscribe(streamHooks.suspended, (event) => { off(); resolve(event.payload.interrupt!); });
    });
    await session.followUp("again", { outputSchema: schema });
    const interrupt = await suspended;
    await expect(session.resume({ interrupt, value: "yes" })).rejects.toMatchObject({ code: "ResumeIncompatible" });
    end = ended();
    await session.resume({ interrupt, value: "yes", outputSchema: schema });
    expect(await end).toMatchObject({ status: "completed", output: { answer: "ok", n: 1 } });
  } finally { await h.dispose(); }
});

it("wraps a non-object output schema as { value } and unwraps the answer and the partial state", async () => {
  const list = z.array(z.object({ n: z.number() }));
  const h = await MockRuntime.create({ modelScripts: [{ text: ['{"value":[{"n":1},', '{"n":2}]}'] }] });
  try {
    const states: unknown[] = [];
    let end: StreamOutcome | undefined;
    for await (const event of h.agent.stream("hi", { outputSchema: list })) {
      if (event.type === "state.changed") states.push(event.payload.state.output);
      if (event.type === "stream.end") end = event.payload;
    }
    const sent = h.provider.calls[0]!.output!.jsonSchema;
    expect(sent).toMatchObject({ type: "object", required: ["value"], additionalProperties: false });
    const { $schema: _, ...inner } = rendered(list);
    expect(sent.properties).toEqual({ value: inner });
    expect(states).toContainEqual([{ n: 1 }]);
    expect(end!.output).toEqual([{ n: 1 }, { n: 2 }]);
  } finally { await h.dispose(); }
  const e = await MockRuntime.create({ modelScripts: [{ text: '{"value":"a"}' }, { text: '{"other":"a"}' }] });
  try {
    expect((await e.agent.generate("hi", { outputSchema: z.enum(["a", "b"]) })).output).toBe("a");
    expect(await e.agent.generate("hi", { outputSchema: z.enum(["a", "b"]), limits: { outputRetries: 0 } })).toMatchObject({
      status: "failed", error: { code: "InvalidData", details: { target: "output" } },
    });
  } finally { await e.dispose(); }
  const o = await MockRuntime.create({ modelScripts: [{ text: '{"answer":"hi"}' }] });
  try {
    await o.agent.generate("hi", { outputSchema: schema });
    expect(o.provider.calls[0]!.output!.jsonSchema).toEqual(rendered(schema));
  } finally { await o.dispose(); }
});

it("keeps a recursive non-object root resolvable and round-trips it", async () => {
  type Tree = string | Tree[];
  const Tree: z.ZodType<Tree> = z.union([z.string(), z.array(z.lazy(() => Tree))]);
  const h = await MockRuntime.create({ modelScripts: [{ text: '{"value":["a",["b"]]}' }] });
  try {
    const outcome = await h.agent.generate("hi", { outputSchema: Tree });
    const sent = h.provider.calls[0]!.output!.jsonSchema;
    const refs = JSON.stringify(sent).match(/"\$ref":"[^"]*"/g) ?? [];
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(ref).toBe('"$ref":"#/properties/value"');
    expect(outcome.output).toEqual(["a", ["b"]]);
  } finally { await h.dispose(); }
});

it("sends $defs of a wrapped root at the wrapper root", async () => {
  const Node: z.ZodType<{ kids: unknown[] }> = z.object({ kids: z.array(z.lazy(() => Node)) });
  const h = await MockRuntime.create({ modelScripts: [{ text: '{"value":[{"kids":[]}]}' }] });
  try {
    const outcome = await h.agent.generate("hi", { outputSchema: z.array(Node) });
    expect(outcome.output).toEqual([{ kids: [] }]);
    const sent = JSON.stringify(h.provider.calls[0]!.output!.jsonSchema);
    for (const ref of sent.match(/"\$ref":"[^"]*"/g) ?? [])
      expect(["#/properties/value", "#/$defs/"].some((p) => ref.includes(p))).toBe(true);
  } finally { await h.dispose(); }
});

it("wraps a nullable object root and stores null for an undefined result", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: '{"value":null}' }, { text: '{"value":{"a":1}}' }, { text: '{}' }] });
  try {
    const nullable = z.object({ a: z.number() }).nullable();
    expect((await h.agent.generate("hi", { outputSchema: nullable })).output).toBeNull();
    expect(h.provider.calls[0]!.output!.jsonSchema).toMatchObject({ required: ["value"] });
    expect((await h.agent.generate("hi", { outputSchema: nullable })).output).toEqual({ a: 1 });
    const optional = await h.agent.generate("hi", { outputSchema: z.string().optional() });
    expect(optional).toMatchObject({ status: "completed", output: null });
  } finally { await h.dispose(); }
});

it("fingerprints the wrap, not only the sent schema", async () => {
  const { outputSpec } = await import("../../src/engine/output.js");
  const item = z.object({ n: z.number() });
  const wrapped = await outputSpec(z.array(item));
  const own = await outputSpec(z.strictObject({ value: z.array(item) }));
  expect(wrapped.jsonSchema).toMatchObject({ required: ["value"], additionalProperties: false });
  expect(own.fingerprint).not.toBe(wrapped.fingerprint);
});

it("keeps state.output null until the wrapper has a value", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: ['{"val', 'ue":["x"]}'] }] });
  try {
    const states: unknown[] = [];
    for await (const event of h.agent.stream("hi", { outputSchema: z.array(z.string()) }))
      if (event.type === "state.changed") states.push(event.payload.state.output);
    expect(states).toContain(null);
    expect(states.slice(0, states.indexOf(["x"]) === -1 ? undefined : 0)).not.toContainEqual({ value: ["x"] });
    expect(states).toContainEqual(["x"]);
    expect(states).not.toContainEqual(expect.objectContaining({ val: expect.anything() }));
  } finally { await h.dispose(); }
});

it("sends the output issues back once and completes with the repaired answer", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: "Sure!" }, { text: '{"answer":"hi"}' }] });
  try {
    const outcome = await h.agent.generate("hi", { outputSchema: schema });
    expect(outcome).toMatchObject({ status: "completed", output: { answer: "hi", n: 1 }, error: null });
    expect(h.provider.calls).toHaveLength(2);
    const { messages } = await h.records(outcome.streamId);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(isRepair(messages[2]!)).toBe(true);
    expect(textOf(messages[2]!)).toContain("answer: expected JSON text");
    expect(h.provider.calls[1]!.messages.at(-1)).toMatchObject({ id: messages[2]!.id });
    expect(h.provider.calls[1]!.output).toEqual(h.provider.calls[0]!.output);
    expect((await h.checkpoint(outcome.threadId)).execution).toBeNull();
  } finally { await h.dispose(); }
});

it("fails with InvalidData when the repaired answer is still invalid", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: "Sure!" }, { text: "Still prose" }, { text: "unused" }] });
  try {
    const outcome = await h.agent.generate("hi", { outputSchema: schema });
    expect(outcome).toMatchObject({ status: "failed", output: null, error: { code: "InvalidData", details: { target: "output" } } });
    expect(h.provider.calls).toHaveLength(2);
    const target = { threadId: outcome.threadId, streamId: outcome.streamId };
    await expect(h.agent.generate({ recover: target }, { outputSchema: schema })).rejects.toMatchObject({ code: "AlreadyTerminal" });
    expect(h.provider.calls).toHaveLength(2);
  } finally { await h.dispose(); }
});

it("does not repair with outputRetries 0 or without a turn left", async () => {
  const scripts = [{ text: "Sure!" }, { text: "Again" }, { text: '{"answer":"late"}' }];
  for (const [limits, calls] of [[{ outputRetries: 0 }, 1], [{ outputRetries: 3, maxTurns: 2 }, 2]] as const) {
    const h = await MockRuntime.create({ modelScripts: scripts });
    try {
      const outcome = await h.agent.generate("hi", { outputSchema: schema, limits });
      expect(outcome).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "output" } } });
      expect(h.provider.calls).toHaveLength(calls);
    } finally { await h.dispose(); }
  }
});

it("repairs a refine failure the same way", async () => {
  const positive = z.object({ n: z.number() }).refine((value) => value.n > 0);
  const h = await MockRuntime.create({ modelScripts: [{ text: '{"n":-5}' }, { text: '{"n":2}' }] });
  try {
    const outcome = await h.agent.generate("hi", { outputSchema: positive });
    expect(outcome).toMatchObject({ status: "completed", output: { n: 2 } });
    expect(h.provider.calls).toHaveLength(2);
  } finally { await h.dispose(); }
});

it("names the issue path in the repair message without the received value", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: '{"answer":98765}' }, { text: '{"answer":"ok"}' }] });
  try {
    const outcome = await h.agent.generate("hi", { outputSchema: schema });
    expect(outcome.status).toBe("completed");
    const repair = (await h.records(outcome.streamId)).messages.find(isRepair)!;
    expect(textOf(repair)).toContain("answer: expected string");
    expect(textOf(repair)).not.toContain("98765");
  } finally { await h.dispose(); }
});

it("recovers after a crash past the repair message and keeps the used retry", async () => {
  const backend = createMemoryBackend();
  const commit = backend.commits.commit;
  let failNext = false, crashed = false;
  backend.commits.commit = async (batch, lease) => {
    if (failNext) {
      failNext = false;
      throw new BeavoryError("StorageUnavailable", "simulated crash");
    }
    const receipt = await commit(batch, lease);
    // Crash on the commit right after the repair message, once.
    if (!crashed && batch.checkpoint.cause === "MessageCommitted" && batch.messages.append.some(isRepair))
      failNext = crashed = true;
    return receipt;
  };
  const h = await MockRuntime.create({ backend, modelScripts: [{ text: "Sure!" }, { text: "Again" }, { text: '{"answer":"late"}' }] });
  try {
    await expect(h.agent.generate("hi", { outputSchema: schema })).rejects.toMatchObject({ code: "StorageUnavailable" });
    expect(h.provider.calls).toHaveLength(1);
    const [thread] = await backend.threads.list();
    const stored = (await h.checkpoint(thread!.id)).execution!;
    expect(stored).toMatchObject({ phase: "BeforeTurn", budgets: { outputRetries: 1 } });
    const target = { threadId: thread!.id, streamId: stored.streamId };
    const outcome = await h.agent.generate({ recover: target }, { outputSchema: schema });
    expect(outcome).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "output" } } });
    expect(h.provider.calls).toHaveLength(2);
    expect((await h.records(outcome.streamId)).messages.filter(isRepair)).toHaveLength(1);
  } finally { await h.dispose(); }
});

it("validates outputRetries as a non-negative integer", async () => {
  expect(new Agent({ id: "retries-zero", model: new MockModel([]).ref, limits: { outputRetries: 0 } }).getLimits().outputRetries).toBe(0);
  expect(() => new Agent({ id: "retries-negative", model: new MockModel([]).ref, limits: { outputRetries: -1 } }))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  const h = await MockRuntime.create();
  try {
    expect(h.agent.getLimits().outputRetries).toBe(1);
    await expect(h.agent.generate("hi", { limits: { outputRetries: 1.5 } })).rejects.toMatchObject({ code: "InvalidConfiguration" });
  } finally { await h.dispose(); }
});

it("does not repair when no model attempt is left", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: "Sure!" }, { text: '{"answer":"late"}' }] });
  try {
    const outcome = await h.agent.generate("hi", { outputSchema: schema, limits: { maxModelAttempts: 1 } });
    expect(outcome).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "output" } } });
    expect(h.provider.calls).toHaveLength(1);
  } finally { await h.dispose(); }
});

it("sums usage across the answer and its repair turn", async () => {
  const h = await MockRuntime.create({
    modelScripts: [
      { text: "Sure!", usage: { inputTokens: 5, outputTokens: 2 } },
      { text: '{"answer":"hi"}', usage: { inputTokens: 7, outputTokens: 3 } },
    ]
  });
  try {
    const outcome = await h.agent.generate("hi", { outputSchema: schema });
    expect(outcome.status).toBe("completed");
    expect(outcome.usage).toMatchObject({ metrics: { inputTokens: { knownTotal: 12, knownAttempts: 2 }, outputTokens: { knownTotal: 5 } } });
  } finally { await h.dispose(); }
});

it("resets partial output at the repair turn's model.start", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: ['{"answer":', '1}'] }, { text: '{"answer":"ok"}' }] });
  try {
    let starts = 0;
    let beforeRepair: unknown;
    const atRepairStart: unknown[] = [];
    for await (const event of h.agent.stream("hi", { outputSchema: schema })) {
      if (event.type === "model.start") starts++;
      if (event.type !== "state.changed") continue;
      if (starts === 1) beforeRepair = event.payload.state.output;
      if (starts === 2 && atRepairStart.length === 0) atRepairStart.push(event.payload.state.output);
    }
    expect(beforeRepair).toEqual({ answer: 1 });
    expect(atRepairStart).toEqual([null]);
  } finally { await h.dispose(); }
});

it("delivers a signal pending at a failed answer in the repair turn", async () => {
  let sent = false;
  let agent!: Agent;
  const plugin: Plugin = {
    id: "signal-at-decision",
    setup: (beavory) => beavory.hook(turnHooks.decision, async (_event, context) => {
      if (sent) return;
      sent = true;
      await agent.sendSignal({ streamId: context.streamId!, content: "also add n" });
    }),
  };
  const h = await MockRuntime.create({ plugins: [plugin], modelScripts: [{ text: "Sure!" }, { text: '{"answer":"hi","n":2}' }] });
  agent = h.agent;
  try {
    const outcome = await h.agent.generate("hi", { outputSchema: schema });
    expect(outcome).toMatchObject({ status: "completed", output: { answer: "hi", n: 2 } });
    expect(h.provider.calls).toHaveLength(2);
    const { messages } = await h.records(outcome.streamId);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user", "user", "assistant"]);
    // The repair is spent, and the signal follows the repair message in the same turn.
    expect(isRepair(messages[2]!)).toBe(true);
    expect(textOf(messages[3]!)).toBe("also add n");
    expect(h.provider.calls[1]!.messages.slice(-2).map((message) => message.id)).toEqual([messages[2]!.id, messages[3]!.id]);
  } finally { await h.dispose(); }
});
