import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
  Agent,
  AssistantMessage,
  MessageCodec,
  defineTool,
  type ModelChunk,
  type ModelResponse,
  type StreamEvent,
  type StreamOutcome,
} from "../../src/index.js";
import { MockModel, type MockModelScript } from "../../src/testing/index.js";

const REQUEST = { model: { providerId: "mock", modelId: "test" }, instructions: { sections: [] }, messages: [], tools: [] };

const INVALID_CONFIGURATION = expect.objectContaining({ code: "InvalidConfiguration" });

function lastText(messages: readonly { content: readonly { type: string; text?: string }[] }[]): string {
  return messages.at(-1)!.content.flatMap((part) => (part.type === "text" ? [part.text!] : [])).join("");
}

async function collect(agent: Agent, input: string): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of agent.stream(input)) events.push(event);
  return events;
}

function outcomeOf(events: readonly StreamEvent[]): StreamOutcome {
  const end = events.find((event) => event.type === "stream.end");
  if (end?.type !== "stream.end") throw new Error("No stream.end event");
  return end.payload;
}

it("streams one text.delta per text entry", async () => {
  const agent = new Agent({ id: "mock-text-deltas", model: new MockModel([{ text: ["Hel", "lo"] }]) });
  try {
    const events = await collect(agent, "hi");
    expect(events.flatMap((event) => (event.type === "text.delta" ? [event.payload.delta] : []))).toEqual(["Hel", "lo"]);
    expect(lastText(outcomeOf(events).messages)).toBe("Hello");
  } finally {
    await agent.shutdown();
  }
});

it("runs the Agent's real tool from a toolCalls entry", async () => {
  const add = defineTool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: ({ a, b }) => ({ sum: a + b }),
  });
  const model = new MockModel([
    { toolCalls: [{ name: "add", input: { a: 2, b: 3 } }] },
    { text: "5" },
  ]);
  const agent = new Agent({ id: "mock-tool-calls", model, tools: { add } });
  try {
    const outcome = await agent.generate("What is 2 + 3?");
    expect(outcome.status).toBe("completed");
    expect(model.calls.length).toBe(2);
    expect(model.calls[1]!.messages.at(-1)).toMatchObject({ role: "tool", toolCallId: "call-0-0" });
  } finally {
    await agent.shutdown();
  }
});

it("streams reasoning before text", async () => {
  const model = new MockModel([{ reasoning: ["think", "ing"], text: "done" }]);
  const agent = new Agent({ id: "mock-reasoning", model });
  try {
    const types = (await collect(agent, "hi"))
      .map((event) => event.type)
      .filter((type) => type.startsWith("reasoning.") || type === "text.start");
    expect(types).toEqual([
      "reasoning.start",
      "reasoning.delta",
      "reasoning.delta",
      "reasoning.end",
      "text.start",
    ]);
  } finally {
    await agent.shutdown();
  }
});

it("defaults finishReason by tool calls", async () => {
  const model = new MockModel([
    { toolCalls: [{ name: "x", input: {} }] },
    { text: "a" },
    { text: "b", finishReason: "length" },
  ]);
  const reasons: (string | undefined)[] = [];
  for (let call = 0; call < 3; call++)
    for await (const chunk of model.stream(
      { model: model.ref, instructions: { sections: [] }, messages: [], tools: [] },
      { signal: new AbortController().signal },
    ) as AsyncIterable<ModelChunk>)
      if (chunk.type === "response") reasons.push(chunk.response.finishReason);
  expect(reasons).toEqual(["tool_calls", "stop", "length"]);
});

it("answers tool calls with a frozen copy of the script input", async () => {
  const input = { a: 1 };
  const model = new MockModel([{ toolCalls: [{ name: "x", input }] }]);
  let args: unknown;
  for await (const chunk of model.stream(
    { model: model.ref, instructions: { sections: [] }, messages: [], tools: [] },
    { signal: new AbortController().signal },
  ))
    if (chunk.type === "response") {
      const part = chunk.response.message.content[0]!;
      if (part.type === "tool-call") args = part.arguments;
    }
  expect(args).toEqual(input);
  expect(args).not.toBe(input);
  expect(Object.isFrozen(args)).toBe(true);
});

it("text: [] answers an empty text without deltas", async () => {
  const agent = new Agent({ id: "mock-empty-text", model: new MockModel([{ text: [] }]) });
  try {
    const events = await collect(agent, "hi");
    expect(events.some((event) => event.type === "text.delta")).toBe(false);
    expect(lastText(outcomeOf(events).messages)).toBe("");
  } finally {
    await agent.shutdown();
  }
});

it("rejects response mixed with generated fields", () => {
  const response: ModelResponse = { message: MessageCodec.encode(new AssistantMessage("x")) };
  expect(() => new MockModel([{ response, text: "x" }])).toThrow(INVALID_CONFIGURATION);
  expect(() => new MockModel([{ response, toolCalls: [] }])).toThrow(INVALID_CONFIGURATION);
  expect(() => new MockModel([{ response, reasoning: "r" }])).toThrow(INVALID_CONFIGURATION);
  expect(() => new MockModel([{ response, finishReason: "stop" }])).toThrow(INVALID_CONFIGURATION);
  expect(() => new MockModel([{ response }])).not.toThrow();
});

it("rejects error with fields that describe a completed answer", () => {
  const error = new Error("boom");
  const response: ModelResponse = { message: MessageCodec.encode(new AssistantMessage("x")) };
  expect(() => new MockModel([{ error, response }])).toThrow(INVALID_CONFIGURATION);
  expect(() => new MockModel([{ error, finishReason: "stop" }])).toThrow(INVALID_CONFIGURATION);
  expect(() => new MockModel([{ error, usage: { inputTokens: 1 } }])).toThrow(INVALID_CONFIGURATION);
  expect(() => new MockModel([{ error, text: "x", reasoning: "r", toolCalls: [{ name: "x", input: {} }] }])).not.toThrow();
});

it("streams the started parts of a partial answer, then throws error", async () => {
  const boom = new Error("boom");
  const model = new MockModel([
    { reasoning: "r", text: ["par", "tial"], toolCalls: [{ name: "x", input: {} }], error: boom },
    { error: boom },
  ]);
  for (const expected of [
    ["reasoning.start", "reasoning.delta", "text.start", "text.delta", "text.delta", "tool.call.start"],
    [],
  ]) {
    const types: string[] = [];
    await expect((async () => {
      for await (const chunk of model.stream(REQUEST, { signal: new AbortController().signal })) types.push(chunk.type);
    })()).rejects.toBe(boom);
    expect(types).toEqual(expected);
  }
});

it("shows a consumer the partial text before the failure", async () => {
  const agent = new Agent({ id: "mock-partial-error", model: new MockModel([{ text: ["par", "tial"], error: new Error("boom") }]) });
  try {
    const events = await collect(agent, "hi");
    expect(events.flatMap((event) => (event.type === "text.delta" ? [event.payload.delta] : []))).toEqual(["par", "tial"]);
    expect(events.find((event) => event.type === "text.end")?.payload).toMatchObject({ status: "interrupted", text: "partial" });
    expect(outcomeOf(events).status).toBe("failed");
  } finally {
    await agent.shutdown();
  }
});

it("fails a model call past the last script with ProviderError", async () => {
  const model = new MockModel([{ text: "a" }]);
  const agent = new Agent({ id: "mock-exhausted", model });
  try {
    expect((await agent.generate("one")).status).toBe("completed");
    await expect(agent.generate("two")).resolves.toMatchObject({
      status: "failed",
      error: expect.objectContaining({ code: "ProviderError" }),
    });
  } finally {
    await agent.shutdown();
  }
});

it("cancels a call that waits on a gate when aborted", async () => {
  const model = new MockModel([{ text: "never", gate: new Promise<void>(() => { }) }]);
  const agent = new Agent({ id: "mock-gate-abort", model });
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const started = Date.now();
    const outcome = await agent.generate("hi", { signal: controller.signal });
    expect(outcome.status).toBe("cancelled");
    expect(Date.now() - started).toBeLessThan(1000);
  } finally {
    await agent.shutdown();
  }
});

it("removes the gate's abort listener once the gate resolves", async () => {
  const controller = new AbortController();
  const add = vi.spyOn(controller.signal, "addEventListener");
  const remove = vi.spyOn(controller.signal, "removeEventListener");
  const model = new MockModel([{ text: "a", gate: Promise.resolve() }]);
  for await (const _chunk of model.stream(REQUEST, { signal: controller.signal }));
  expect(add).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]![1]);
});

it("throws Cancelled without waiting when the call is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  const add = vi.spyOn(controller.signal, "addEventListener");
  const model = new MockModel([{ text: "never", gate: new Promise<void>(() => { }) }]);
  const chunks = model.stream(REQUEST, { signal: controller.signal })[Symbol.asyncIterator]();
  await expect(chunks.next()).rejects.toMatchObject({ code: "Cancelled" });
  expect(add).not.toHaveBeenCalled();
});

it("withModel copies share calls and the script cursor", async () => {
  const model = new MockModel([{ text: "first" }, { text: "second" }]);
  const copy = model.withModel("other");
  expect(copy.ref).toEqual({ providerId: "mock", modelId: "other" });
  const viaCopy = new Agent({ id: "mock-copy", model: copy });
  const viaModel = new Agent({ id: "mock-original", model });
  try {
    expect(lastText((await viaCopy.generate("a")).messages)).toBe("first");
    expect(lastText((await viaModel.generate("b")).messages)).toBe("second");
    expect(model.calls.length).toBe(2);
  } finally {
    await viaCopy.shutdown();
    await viaModel.shutdown();
  }
});

it("accepts the usage the runtime accepts, including null counts", () => {
  expect(() => new MockModel([{ usage: { outputTokens: null, inputTokens: 3 } }])).not.toThrow();
});

it("rejects malformed scripts at construction", () => {
  const bad: unknown[] = [
    [{ toolCalls: [{ name: "x", input: [] as never }] }],
    [{ toolCalls: [{ name: "x", input: new Date() as never }] }],
    [{ toolCalls: [{ name: "x", input: { n: Number.NaN } }] }],
    [{ toolCalls: [{ name: "", input: {} }] }],
    [{ txt: "x" } as never],
    [{ text: [1] as never }],
    [{ reasoning: 1 as never }],
    [{ finishReason: 5 as never }],
    [{ usage: "x" as never }],
    [{ usage: { inputTokens: Number.NaN } }],
    [{ usage: { inputTokens: "1" as never } }],
    [{ usage: { bogus: 1 } as never }],
    [{ usage: { inputTokens: 1.5 } }],
    [{ usage: { inputTokens: -1 } }],
    [{ error: "boom" as never }],
    [{ gate: 5 as never }],
    [{ chunks: 5 as never }],
    [{ response: 5 as never }],
    [{ toolCalls: [{ name: "x", input: {}, id: "mine" } as never] }],
    [null],
    "not an array",
  ];
  for (const scripts of bad)
    expect(() => new MockModel(scripts as readonly MockModelScript[])).toThrow(INVALID_CONFIGURATION);
});
