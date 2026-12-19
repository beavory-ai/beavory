import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
  Agent,
  AssistantMessage,
  Controller,
  MessageCodec,
  defineTool,
  defineEffect,
  type Plugin,
  type Tool,
} from "../src/index.js";
import { ScriptedProvider, type ModelScript } from "../src/testing/scripted-provider.js";

const call = (toolCallId: string): ModelScript => ({
  response: {
    message: MessageCodec.encode(
      new AssistantMessage([{ type: "tool-call", toolCallId, toolName: "work", arguments: {} }]),
    ),
  },
});

async function start(scripts: ModelScript[], tool: Tool, plugins: readonly Plugin[] = []) {
  const model = new ScriptedProvider(scripts);
  const agent = new Agent({ id: "agent", model, tools: { work: tool } });
  const controller = new Controller({ id: "runtime", agent, plugins });
  await controller.initialize();
  const session = await controller.createSession();
  const thread = await session.thread.create();
  const ends: { type: string; status?: string; code?: string }[] = [];
  session.subscribe((event) => {
    if (event.type === "stream.end" || event.type === "stream.error")
      ends.push({
        type: event.type,
        status: (event.payload as { status?: string }).status,
        code: (event.payload as { error?: { code?: string } }).error?.code,
      });
  });
  const followUp = async (text: string) => {
    const before = ends.length;
    await session.followUp(text);
    await vi.waitFor(() => expect(ends.length > before && session.isIdle()).toBe(true));
    return ends.at(-1)!;
  };
  const activeStreamId = async () =>
    (await controller.queries.requireThread(thread.id)).activeStreamId;
  return { model, controller, session, followUp, activeStreamId };
}

const toolMessages = (model: ScriptedProvider) =>
  model.calls.flatMap((request) =>
    request.messages.filter((message) => message.role === "tool").map((message) => JSON.stringify(message)),
  );

it.each([
  ["an effect output fails validation", "invalid"],
  ["an effect key is reused with another input", "reuse"],
] as const)("keeps the Thread usable when %s on a later followUp", async (_name, mode) => {
  let executions = 0,
    amount = 0;
  const Effect = defineEffect({
    id: "charge",
    version: 1,
    inputSchema: z.object({ amount: z.number() }),
    outputSchema: z.object({ receipt: z.number() }),
    execute: async () => {
      executions++;
      return (mode === "invalid" ? { receipt: "bad" } : { receipt: executions }) as { receipt: number };
    },
  });
  const tool = defineTool({
    name: "work",
    description: "work",
    inputSchema: z.object({}),
    execute: async (_input, context) => {
      await context.effects.execute(
        Effect,
        { amount: mode === "reuse" ? ++amount : 1 },
        { key: "order-1" },
      );
      return "ok";
    },
  });
  const { model, controller, followUp, activeStreamId } = await start(
    [call("a"), { text: "one" }, call("b"), { text: "two" }, { text: "three" }],
    tool,
    [{ id: "effects", setup: (tessar) => tessar.effects.register(Effect) }],
  );
  try {
    expect(await followUp("first")).toMatchObject({ type: "stream.end", status: "completed" });
    expect(await followUp("second")).toMatchObject({ type: "stream.end", status: "completed" });
    expect(executions).toBe(1);
    expect(toolMessages(model).at(-1)).toContain("Tool failed:");
    expect(await activeStreamId()).toBeNull();
    expect(await followUp("third")).toMatchObject({ type: "stream.end", status: "completed" });
  } finally {
    await controller.dispose();
  }
});

it("records a tool result with a lone surrogate as well-formed text and keeps the Thread usable", async () => {
  const tool = defineTool({
    name: "work",
    description: "work",
    inputSchema: z.object({}),
    execute: async () => "😀😀😀".slice(0, 3),
  });
  const { model, controller, session, followUp, activeStreamId } = await start(
    [call("a"), { text: "one" }, { text: "two" }],
    tool,
  );
  try {
    expect(await followUp("first")).toMatchObject({ type: "stream.end", status: "completed" });
    const stored = JSON.stringify(session.state.get().messages);
    expect(stored).toContain("😀�");
    expect(toolMessages(model).at(-1)).toContain("😀�");
    expect(await activeStreamId()).toBeNull();
    expect(await followUp("second")).toMatchObject({ type: "stream.end", status: "completed" });
  } finally {
    await controller.dispose();
  }
});

it("records model text with a lone surrogate as well-formed text", async () => {
  const tool = defineTool({ name: "work", description: "work", inputSchema: z.object({}), execute: async () => "ok" });
  const { controller, session, followUp, activeStreamId } = await start(
    [{ text: "😀😀😀".slice(0, 3) }, { text: "two" }],
    tool,
  );
  try {
    expect(await followUp("first")).toMatchObject({ type: "stream.end", status: "completed" });
    expect(JSON.stringify(session.state.get().messages)).toContain("😀�");
    expect(await activeStreamId()).toBeNull();
    expect(await followUp("second")).toMatchObject({ type: "stream.end", status: "completed" });
  } finally {
    await controller.dispose();
  }
});

it("reports U+0000 in a tool result as a tool failure", async () => {
  const tool = defineTool({ name: "work", description: "work", inputSchema: z.object({}), execute: async () => "a\u0000b" });
  const { model, controller, followUp, activeStreamId } = await start(
    [call("a"), { text: "one" }, { text: "two" }],
    tool,
  );
  try {
    expect(await followUp("first")).toMatchObject({ type: "stream.end", status: "completed" });
    expect(toolMessages(model).at(-1)).toContain("Tool failed:");
    expect(await activeStreamId()).toBeNull();
    expect(await followUp("second")).toMatchObject({ type: "stream.end", status: "completed" });
  } finally {
    await controller.dispose();
  }
});

it("fails the stream, without leaving it running, when model text holds U+0000", async () => {
  const tool = defineTool({ name: "work", description: "work", inputSchema: z.object({}), execute: async () => "ok" });
  const { controller, followUp, activeStreamId } = await start(
    [{ text: "a\u0000b" }, { text: "two" }],
    tool,
  );
  try {
    expect(await followUp("first")).toMatchObject({ type: "stream.end", status: "failed" });
    expect(await activeStreamId()).toBeNull();
    expect(await followUp("second")).toMatchObject({ type: "stream.end", status: "completed" });
  } finally {
    await controller.dispose();
  }
});

const unstorableMessage = "bad \u0000 " + "😀".slice(0, 1);

it("reports a tool error whose message holds U+0000 and a lone surrogate as a tool failure", async () => {
  const tool = defineTool({
    name: "work",
    description: "work",
    inputSchema: z.object({}),
    execute: async () => {
      throw new Error(unstorableMessage);
    },
  });
  const { model, controller, followUp, activeStreamId } = await start(
    [call("a"), { text: "one" }, { text: "two" }],
    tool,
  );
  try {
    expect(await followUp("first")).toMatchObject({ type: "stream.end", status: "completed" });
    expect(toolMessages(model).at(-1)).toContain("Tool failed: bad � �");
    expect(await activeStreamId()).toBeNull();
    expect(await followUp("second")).toMatchObject({ type: "stream.end", status: "completed" });
  } finally {
    await controller.dispose();
  }
});

it("fails the stream, without leaving it running, when a model adapter throws an unstorable message", async () => {
  const tool = defineTool({ name: "work", description: "work", inputSchema: z.object({}), execute: async () => "ok" });
  const { controller, followUp, activeStreamId } = await start(
    [{ error: new Error(unstorableMessage) }, { text: "two" }],
    tool,
  );
  try {
    expect(await followUp("first")).toMatchObject({ type: "stream.end", status: "failed" });
    expect(await activeStreamId()).toBeNull();
    expect(await followUp("second")).toMatchObject({ type: "stream.end", status: "completed" });
  } finally {
    await controller.dispose();
  }
});
