import { expect, it } from "vitest";
import { z } from "zod";
import { AgentHarness } from "../../src/testing/harness.js";
import { Agent } from "../../src/agent.js";
import { Controller } from "../../src/controller.js";
import { TessarError } from "../../src/errors.js";
import { AssistantMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import type { ModelAdapter } from "../../src/models/contract.js";
import type { RuntimeState } from "../../src/runtime-state.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import { getThread } from "../../src/state/thread-operations.js";
import { defineTool } from "../../src/tools/tool.js";
import { InputDecision, context as contextHooks, input as inputHooks, type StreamOutcome } from "../../src/events/type.js";
import type { Plugin } from "../../src/plugins/context.js";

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
const ask = defineTool({
  name: "ask",
  description: "Ask",
  inputSchema: z.object({}),
  payloadSchema: z.json(),
  responseSchema: z.json(),
  execute: (_input, context) => context.suspend("question"),
});
const noop = defineTool({ name: "noop", description: "Noop", inputSchema: z.object({}), execute: () => "done" });

it("sends the JSON Schema to the provider", async () => {
  const h = await AgentHarness.create({ outputSchema: schema, modelScripts: [{ text: '{"answer":"hi"}' }] });
  try {
    await h.agent.generate("hi");
    expect(h.provider.calls[0]!.output).toEqual({ name: "output", jsonSchema: rendered(schema) });
    expect(h.provider.calls[0]!.output).not.toHaveProperty("strict");
  } finally { await h.dispose(); }
  const plain = await AgentHarness.create({ modelScripts: [{ text: "x" }] });
  try {
    await plain.agent.generate("hi");
    expect(plain.provider.calls[0]).not.toHaveProperty("output");
  } finally { await plain.dispose(); }
});

it("stores the parsed output on completion", async () => {
  const deltas = ['{"answer":', '"hi"}'];
  const h = await AgentHarness.create({ outputSchema: schema, modelScripts: [{ textDeltas: deltas }, { textDeltas: deltas }] });
  const expected = { answer: "hi", n: 1 };
  try {
    let last: RuntimeState | undefined;
    let end: StreamOutcome | undefined;
    let deltaCount = 0;
    for await (const event of h.agent.stream("hi")) {
      if (event.type === "text.delta") deltaCount++;
      if (event.type === "state.changed") last = event.payload.state;
      if (event.type === "stream.end") end = event.payload;
    }
    expect(deltaCount).toBe(2);
    expect(end!.output).toEqual(expected);
    expect(last!.output).toEqual(expected);
    const thread = (await getThread(h.controller, end!.threadId))!;
    expect((await thread.getStream(end!.streamId))!.output).toEqual(expected);
    expect((await h.agent.generate("again")).output).toEqual(expected);
  } finally { await h.dispose(); }
});

it("fails with InvalidData when the final text is not JSON or breaks the schema", async () => {
  const cases = [
    { text: "Sure!", issues: ["value: expected JSON text"] },
    { text: '{"answer": 1}', issues: ["answer: expected string"] },
  ];
  for (const { text, issues } of cases) {
    const h = await AgentHarness.create({ outputSchema: schema, modelScripts: [{ text }] });
    try {
      const outcome = await h.agent.generate("hi");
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
  const h = await AgentHarness.create({
    outputSchema: schema,
    tools: { ask },
    modelScripts: [toolCall("ask"), { text: '{"answer":"ok"}' }],
  });
  try {
    const suspended = await h.agent.generate("hi");
    expect(suspended).toMatchObject({ status: "suspended", output: null });
    expect((await h.records(suspended.streamId)).stream.output).toBeNull();
    const resumed = await h.agent.generate({
      resume: { interrupt: { id: suspended.interrupt!.id, threadId: suspended.threadId }, value: "yes" },
    });
    expect(resumed).toMatchObject({ status: "completed", output: { answer: "ok", n: 1 } });
  } finally { await h.dispose(); }

  const limited = await AgentHarness.create({
    outputSchema: schema, tools: { noop }, limits: { maxTurns: 1 }, modelScripts: [toolCall("noop")],
  });
  try {
    const stopped = await limited.agent.generate("hi");
    expect(stopped).toMatchObject({ status: "stopped", reason: "MaxTurns", output: null });
    expect((await limited.records(stopped.streamId)).stream.output).toBeNull();
  } finally { await limited.dispose(); }

  const gated = await AgentHarness.create({
    outputSchema: schema, modelScripts: [{ gate: new Promise<void>(() => {}), text: '{"answer":"late"}' }],
  });
  try {
    const stream = gated.agent.stream("hi");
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
      if (request.output) throw new TessarError("UnsupportedOption", "Structured output is not supported");
    },
    async *stream() {
      streamed++;
    },
  };
  const agent = new Agent({ id: "no-output", model: adapter, outputSchema: schema });
  const controller = new Controller({
    id: "no-output-controller",
    agent,
    plugins: [{ id: "storage", setup: (tessar) => tessar.storage.register(backend) }],
  });
  await controller.initialize();
  try {
    await expect(agent.generate("hi")).rejects.toMatchObject({ code: "UnsupportedOption" });
    expect(streamed).toBe(0);
    expect(await backend.threads.list()).toHaveLength(0);
  } finally { await controller.dispose(); }
});

it("per-call outputSchema overrides the Agent's", async () => {
  const call = z.object({ verdict: z.boolean() });
  const h = await AgentHarness.create({ outputSchema: schema, modelScripts: [{ text: '{"verdict":true}' }] });
  try {
    const outcome = await h.agent.generate("hi", { outputSchema: call });
    expect(h.provider.calls[0]!.output!.jsonSchema).toEqual(rendered(call));
    expect(outcome.output).toEqual({ verdict: true });
  } finally { await h.dispose(); }
});

it("a z.date() output fails at completion", async () => {
  const h = await AgentHarness.create({
    outputSchema: z.object({ at: z.string().transform((value) => new Date(value)) }),
    modelScripts: [{ text: '{"at":"2026-12-19T00:00:00.000Z"}' }],
  });
  try {
    const outcome = await h.agent.generate("hi");
    expect(outcome).toMatchObject({
      status: "failed",
      output: null,
      error: { code: "InvalidData", details: { target: "output" } },
    });
  } finally { await h.dispose(); }
});

it("rejects an outputSchema that is not a Zod schema", () => {
  const adapter: ModelAdapter = { ref: { providerId: "p", modelId: "m" }, validate() {}, async *stream() {} };
  expect(() => new Agent({ id: "bad-output", model: adapter, outputSchema: {} as never })).toThrowError(
    expect.objectContaining({ code: "InvalidConfiguration" }),
  );
});

it("fails when a context.prepare hook removes or changes output", async () => {
  const transforms = [
    ({ output: _output, ...request }: { output?: unknown }) => request,
    (request: object) => ({ ...request, output: { name: "output", jsonSchema: { type: "string" } } }),
  ];
  for (const transform of transforms) {
    const plugin: Plugin = {
      id: "output-transform",
      setup: (tessar) => tessar.hook(contextHooks.prepare, (event) => transform(event.payload) as never),
    };
    const h = await AgentHarness.create({ outputSchema: schema, plugins: [plugin], modelScripts: [{ text: '{"answer":"hi"}' }] });
    try {
      const outcome = await h.agent.generate("hi");
      expect(outcome).toMatchObject({ status: "failed", output: null, error: { code: "ModelContextIncompatible" } });
      expect(h.provider.calls).toHaveLength(0);
    } finally { await h.dispose(); }
  }
});

it("parses the output of an input a plugin handles without a model call", async () => {
  const handled = (text: string): Plugin => ({
    id: "handled",
    setup: (tessar) => tessar.hook(inputHooks.prepare, () =>
      InputDecision.handled({ output: [MessageCodec.encode(new AssistantMessage(text))] })),
  });
  const valid = await AgentHarness.create({ outputSchema: schema, plugins: [handled('{"answer":"cached"}')] });
  try {
    expect(await valid.agent.generate("hi")).toMatchObject({ status: "completed", output: { answer: "cached", n: 1 } });
    expect(valid.provider.calls).toHaveLength(0);
  } finally { await valid.dispose(); }
  const prose = await AgentHarness.create({ outputSchema: schema, plugins: [handled("cached answer")] });
  try {
    expect(await prose.agent.generate("hi")).toMatchObject({
      status: "failed",
      output: null,
      error: { code: "InvalidData", details: { target: "output" } },
    });
  } finally { await prose.dispose(); }
});
