import { expect, it } from "vitest";
import { z } from "zod";
import { Tool, createTool, ToolSuspension } from "@beavory/core/tool";
import { ToolMessage } from "../../src/messages/message.js";

it("infers Zod arguments and describes their input before transforms", async () => {
  const schema = z.object({ count: z.string().transform(Number) });
  const tool = createTool({
    name: "count",
    description: "Count",
    inputSchema: schema,
    execute: ({ count }) => ({ count: count + 1 }),
  });
  expect(tool).toBeInstanceOf(Tool);
  expect(tool.inputJsonSchema).toMatchObject({
    properties: { count: { type: "string" } },
  });
  const { message } = (await tool.execute(schema.parse({ count: "2" }), {} as never)) as { message: ToolMessage };
  expect(message).toBeInstanceOf(ToolMessage);
  expect(message.content).toEqual([{ type: "data", data: { count: 3 } }]);
  expect(() => schema.parse({ count: 2 })).toThrow();
  if (false) {
    // @ts-expect-error execute receives the parsed number, not the model's string
    tool.execute({ count: "2" }, {} as never);
  }
});

it.each(
  ["done", 3, true, null, [1, 2], { sum: 3 }].map((value) => ({ value })),
)("normalizes JSON output $value", async ({ value }) => {
  const tool = createTool({
    name: "value",
    description: "Value",
    inputSchema: z.object({}),
    execute: async () => value,
  });
  expect(await tool.execute({}, {} as never)).toMatchObject({
    message: {
      role: "tool",
      content:
        typeof value === "string"
          ? [{ type: "text", text: value }]
          : [{ type: "data", data: value }],
    },
    output: value,
  });
});

it("preserves an explicit ToolMessage instead of wrapping it again", async () => {
  const message = new ToolMessage("cached", {
    id: "cached-result",
    metadata: { source: "cache" },
    providerState: { marker: 1 },
  });
  const tool = createTool({
    name: "cached",
    description: "Cached",
    inputSchema: z.object({}),
    execute: () => message,
  });
  expect(await tool.execute({}, {} as never)).toEqual({ message, output: null });
});

it.each([undefined, NaN, 1n, new Date()])(
  "rejects missing or non-JSON output %s",
  async (value) => {
    const tool = createTool({
      name: "bad",
      description: "Bad",
      inputSchema: z.object({}),
      execute: () => value as never,
    });
    await expect(tool.execute({}, {} as never)).rejects.toThrow();
  },
);

it("preserves suspension control values while ordinary JSON stays tool data", async () => {
  const waiting = new ToolSuspension({ question: "Choose" });
  const ask = createTool({
    name: "ask",
    description: "Ask",
    inputSchema: z.object({}),
    execute: () => waiting,
  });
  expect(await ask.execute({}, {} as never)).toBe(waiting);
  const data = createTool({
    name: "data",
    description: "Data",
    inputSchema: z.object({}),
    execute: () => ({ payload: { question: "Choose" } }),
  });
  expect(await data.execute({}, {} as never)).toMatchObject({ message: expect.any(ToolMessage) });
  expect(() => new ToolSuspension(new Date() as never)).toThrow();
});

it("infers parsed resume responses and original tool arguments", () => {
  const ask = createTool({
    payloadSchema: z.json(),
    name: "ask",
    description: "Ask",
    inputSchema: z.object({ count: z.number() }),
    responseSchema: z.string().transform(Number),
    execute: (_input, context) => context.suspend("Choose"),
    resume: (response, input) => {
      const sum: number = response + input.count;
      if (false) {
        // @ts-expect-error Parsed resume response is a number
        const text: string = response;
        void text;
      }
      return sum;
    },
  });
  expect(ask.responseSchema!.parse("2")).toBe(2);
});

it("accepts a conditional suspension alongside an asynchronous result", async () => {
  const ask = createTool({
    payloadSchema: z.json(), responseSchema: z.json(),
    name: "ask",
    description: "Ask",
    inputSchema: z.object({ approval: z.boolean() }),
    execute: (input, context) =>
      input.approval ? context.suspend("Approve?") : Promise.resolve("saved"),
  });
  expect(await ask.execute({ approval: false }, {} as never)).toMatchObject({ message: expect.any(ToolMessage) });
  const context = { suspend: (payload: string) => new ToolSuspension(payload) };
  expect(
    await ask.execute({ approval: true }, context as never),
  ).toBeInstanceOf(ToolSuspension);
});

it("exposes inputSchema and inputJsonSchema", () => {
  const tool = createTool({
    name: "t",
    description: "d",
    inputSchema: z.object({ q: z.string() }),
    execute: async () => null,
  });
  expect(tool.inputJsonSchema).toMatchObject({
    type: "object",
    properties: { q: { type: "string" } },
    required: ["q"],
  });
  expect("jsonSchema" in tool).toBe(false);
});

it("rejects an input schema JSON Schema cannot represent when created", () => {
  expect(() =>
    createTool({
      name: "t",
      description: "d",
      inputSchema: z.object({ at: z.date() }),
      execute: async () => null,
    }),
  ).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
