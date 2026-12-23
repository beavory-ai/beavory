import { expect, it } from "vitest";
import { z } from "zod";
import { defineTool, Tool, ToolSuspension } from "../../src/tools/tool.js";
import { AssistantMessage, ToolMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { MockRuntime } from "../../src/testing/mock-runtime.js";

const context = { suspend: (payload: unknown) => new ToolSuspension(payload as never) } as never;
const PREFIX = "toolOutput does not match its schema:";

it("returns the parsed value", async () => {
  const tool = defineTool({
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema: z.object({ n: z.number().default(1) }),
    execute: async () => ({}),
  });
  const { message } = (await tool.execute({}, context)) as { message: ToolMessage };
  expect(message.content).toEqual([{ type: "data", data: { n: 1 } }]);
  expect(tool.outputJsonSchema).toMatchObject({
    type: "object",
    properties: { n: { type: "number" } },
    required: ["n"],
  });
  expect(Object.isFrozen(tool.outputJsonSchema)).toBe(true);
});

it("parses a transform from its input type", async () => {
  const tool = defineTool({
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema: z.object({ n: z.string().transform(Number) }),
    execute: async () => ({ n: "2" }),
  });
  const { message } = (await tool.execute({}, context)) as { message: ToolMessage };
  expect(message.content).toEqual([{ type: "data", data: { n: 2 } }]);
  expect(tool.outputJsonSchema).toMatchObject({ properties: { n: {} }, required: ["n"] });
});

it("rejects a result that does not match", async () => {
  const tool = defineTool({
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema: z.object({ n: z.number() }),
    execute: async () => ({ n: "x" }) as never,
  });
  const error = await tool.execute({}, context).catch((error: unknown) => error);
  expect(error).toMatchObject({ code: "InvalidData", details: { target: "toolOutput", tool: "t" } });
  const message = (error as Error).message;
  expect(message.startsWith(PREFIX)).toBe(true);
  expect(message).toContain("n");
  expect(message).not.toContain('"x"');
});

const mismatch = async (outputSchema: z.ZodType, result: unknown) => {
  const tool = defineTool({
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema,
    execute: async () => result as never,
  });
  const error = await tool.execute({}, context).catch((error: unknown) => error);
  expect(error).toMatchObject({ code: "InvalidData", details: { target: "toolOutput", tool: "t" } });
  return (error as Error).message.slice(PREFIX.length + 1);
};

it("names schema fields in an issue path but hides keys that come from the data", async () => {
  expect(await mismatch(z.object({ user: z.object({ age: z.number() }) }), { user: { age: "LEAKCHECK" } }))
    .toBe("user.age: expected number");
  expect(await mismatch(z.record(z.string(), z.number()), { "ben@example.com": "LEAKCHECK" }))
    .toBe("*: expected number");
  expect(await mismatch(z.object({ byEmail: z.record(z.string(), z.object({ n: z.number() })) }), { byEmail: { "ben@example.com": { n: "LEAKCHECK" } } }))
    .toBe("byEmail.*.n: expected number");
  expect(await mismatch(z.object({ items: z.array(z.object({ id: z.string() })) }), { items: [{ id: "a" }, { id: 7 }] }))
    .toBe("items.1.id: expected string");
  expect(await mismatch(z.object({ a: z.number() }).catchall(z.number()), { a: 1, "sk-SECRET": "LEAKCHECK" }))
    .toBe("*: expected number");
  expect(await mismatch(z.object({ kind: z.enum(["a", "b"]) }), { kind: "LEAKCHECK" }))
    .toBe("kind: invalid_value");
  expect(await mismatch(z.union([z.object({ a: z.number() }), z.record(z.string(), z.number())]).optional(), { a: "LEAKCHECK" }))
    .not.toContain("LEAKCHECK");
});

it("rejects a ToolMessage", async () => {
  const tool = defineTool({
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema: z.object({ n: z.number() }),
    execute: async () => new ToolMessage("hi") as never,
  });
  await expect(tool.execute({}, context)).rejects.toMatchObject({
    code: "InvalidData", details: { target: "toolOutput", tool: "t" },
    message: expect.stringContaining("expected a value, not a ToolMessage"),
  });
});

it("does not validate a suspension", async () => {
  const tool = defineTool({
    payloadSchema: z.json(), responseSchema: z.json(),
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema: z.object({ n: z.number() }),
    execute: (_input, context) => context.suspend({}),
  });
  expect(await tool.execute({}, context)).toBeInstanceOf(ToolSuspension);
});

it("validates resume results", async () => {
  const tool = defineTool({
    payloadSchema: z.json(),
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema: z.object({ n: z.number() }),
    responseSchema: z.string(),
    execute: (_input, context) => context.suspend({}),
    resume: () => ({ n: "x" }) as never,
  });
  await expect(
    Promise.resolve().then(() => tool.resume!("yes", {}, context)),
  ).rejects.toMatchObject({ code: "InvalidData", details: { target: "toolOutput", tool: "t" } });
});

it("validates a resume response that is the result", async () => {
  const tool = defineTool({
    payloadSchema: z.json(),
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema: z.object({ n: z.number() }),
    responseSchema: z.unknown(),
    execute: (_input, context) => context.suspend({}),
  });
  await expect(tool.resume!({ n: "x" }, {}, context)).rejects.toMatchObject({ code: "InvalidData", details: { target: "toolOutput", tool: "t" } });
  expect(await tool.resume!({ n: 1 }, {}, context)).toMatchObject({ output: { n: 1 } });
});

it("adds no resume to a tool with only an outputSchema", () => {
  const tool = defineTool({
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema: z.object({ n: z.number() }),
    execute: async () => ({ n: 1 }),
  });
  expect(tool.resume).toBeUndefined();
});

it("no output schema keeps today's behavior", async () => {
  const tool = defineTool({
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    execute: async () => new ToolMessage("hi"),
  });
  expect(await tool.execute({}, context)).toMatchObject({ message: expect.any(ToolMessage), output: null });
  expect(tool.outputJsonSchema).toBeUndefined();
});

it("reports an invalid result to the model as a tool failure without retrying", async () => {
  let calls = 0;
  const t = defineTool({
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema: z.object({ n: z.number() }),
    retry: { maxRetries: 2, delayMs: 0 },
    execute: () => {
      calls++;
      return { n: "x" } as never;
    },
  });
  const harness = await MockRuntime.create({
    tools: { t },
    modelScripts: [
      {
        response: {
          message: MessageCodec.encode(new AssistantMessage([
            { type: "tool-call", toolName: "t", toolCallId: "call", arguments: {} },
          ]))
        }
      },
      { text: "done" },
    ],
  });
  try {
    const result = await harness.agent.generate("use t");
    expect(result.status).toBe("completed");
    expect(calls).toBe(1);
    const sent = harness.provider.calls[1]!.messages.find((message) => message.role === "tool")!;
    const text = (sent.content as { type: string; text: string }[])[0]!.text;
    expect(text.startsWith("Tool failed: " + PREFIX)).toBe(true);
    const records = await harness.records(result.streamId);
    expect(records.tools[0]).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "toolOutput", tool: "t" } } });
  } finally {
    await harness.dispose();
  }
});

it("checks a resumed value of a tool without resume", async () => {
  const resumed = async (value: unknown) => {
    const t = defineTool({
      payloadSchema: z.json(), responseSchema: z.json(),
      name: "t",
      description: "d",
      inputSchema: z.object({}),
      outputSchema: z.object({ n: z.number().default(1) }),
      execute: (_input, context) => context.suspend({}),
    });
    const harness = await MockRuntime.create({
      tools: { t },
      modelScripts: [
        {
          response: {
            message: MessageCodec.encode(new AssistantMessage([
              { type: "tool-call", toolName: "t", toolCallId: "call", arguments: {} },
            ]))
          }
        },
        { text: "done" },
      ],
    });
    try {
      const first = await harness.agent.generate("use t");
      expect(first.status).toBe("suspended");
      await harness.collect(harness.agent.stream({ resume: { interrupt: first.interrupt!, value: value as never } }));
      return harness.provider.calls[1]!.messages.find((message) => message.role === "tool")!.content;
    } finally {
      await harness.dispose();
    }
  };
  const failed = (await resumed({ n: "x" })) as { type: string; text: string }[];
  expect(failed[0]!.text.startsWith("Tool failed: " + PREFIX)).toBe(true);
  expect(await resumed({})).toEqual([{ type: "data", data: { n: 1 } }]);
});

// The Agent aliases a tool registered under another key this way.
const aliased = async (tool: Tool) => new Tool({ ...tool, name: "alias" });

it("runs an aliased tool with an outputSchema and returns the parsed value", async () => {
  const t = defineTool({
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema: z.object({ n: z.string().transform(Number) }),
    execute: async () => ({ n: "2" }),
  });
  const harness = await MockRuntime.create({
    tools: { alias: t },
    modelScripts: [
      {
        response: {
          message: MessageCodec.encode(new AssistantMessage([
            { type: "tool-call", toolName: "alias", toolCallId: "call", arguments: {} },
          ]))
        }
      },
      { text: "done" },
    ],
  });
  try {
    const result = await harness.agent.generate("use alias");
    expect(result.status).toBe("completed");
    const sent = harness.provider.calls[1]!.messages.find((message) => message.role === "tool")!;
    expect(sent.content).toEqual([{ type: "data", data: { n: 2 } }]);
  } finally {
    await harness.dispose();
  }
});

it("parses the resume result of an aliased tool once", async () => {
  const alias = await aliased(defineTool({
    payloadSchema: z.json(),
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema: z.object({ n: z.string().transform(Number) }),
    responseSchema: z.string(),
    execute: (_input, context) => context.suspend({}),
    resume: () => ({ n: "2" }),
  }));
  expect(await alias.resume!("yes", {}, context)).toMatchObject({ output: { n: 2 } });
});

it("keeps the configurationId of an aliased tool with only a responseSchema", async () => {
  const t = defineTool({
    payloadSchema: z.json(),
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema: z.object({ n: z.number() }),
    responseSchema: z.unknown(),
    execute: (_input, context) => context.suspend({}),
  });
  const alias = await aliased(t);
  expect(alias.configurationId).toBe(t.configurationId);
  expect(await alias.resume!({ n: 1 }, {}, context)).toMatchObject({ output: { n: 1 } });
});

it("aliases a tool without an outputSchema as before", async () => {
  const t = defineTool({
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    execute: async () => new ToolMessage("hi"),
  });
  const alias = await aliased(t);
  expect(alias.name).toBe("alias");
  expect(alias.configurationId).toBe(t.configurationId);
  expect(await alias.execute({}, context)).toMatchObject({ message: expect.any(ToolMessage), output: null });
});

it("runs a tool built from a spread of another tool", async () => {
  const t = defineTool({
    name: "t",
    description: "d",
    inputSchema: z.object({}),
    outputSchema: z.object({ n: z.string().transform(Number) }),
    execute: async () => ({ n: "2" }),
  });
  const copy = defineTool({ ...t, name: "copy" });
  const { message } = (await copy.execute({}, context)) as { message: ToolMessage };
  expect(message.content).toEqual([{ type: "data", data: { n: 2 } }]);
});
