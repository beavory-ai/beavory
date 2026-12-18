import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
  Agent,
  AssistantMessage,
  Controller,
  MessageCodec,
  createTool,
  defineEffect,
  type Plugin,
  type Tool,
} from "../src/index.js";
import { ScriptedProvider, type ModelScript } from "../src/testing/scripted-provider.js";

const call = (toolCallId: string): ModelScript => ({
  response: {
    message: MessageCodec.encode(
      new AssistantMessage([{ type: "tool-call", toolCallId, name: "work", arguments: {} }]),
    ),
  },
});

async function session(scripts: ModelScript[], tool: Tool, plugins: readonly Plugin[] = []) {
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
  const tool = createTool({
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
  const { model, controller, followUp, activeStreamId } = await session(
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
