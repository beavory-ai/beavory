import { expect, it } from "vitest";
import { z } from "zod";
import { AgentHarness } from "../../src/testing/harness.js";
import { AssistantMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { defineTool } from "../../src/tools/tool.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";

const callScript = (toolName: string) => ({
  response: {
    message: MessageCodec.encode(
      new AssistantMessage([{ type: "tool-call", toolName, toolCallId: "call-0", arguments: {} }]),
    ),
  },
});
const agentContext = z.object({ tenantId: z.string(), plan: z.string() });

function reader(contextSchema?: z.ZodType) {
  return defineTool({
    name: "read",
    description: "Read context",
    inputSchema: z.object({}),
    contextSchema,
    execute: (_input, ctx) => ({ has: "context" in ctx, context: (ctx.context ?? null) as never }),
  });
}

it("gives a tool its parsed slice of the context", async () => {
  const seen: unknown[] = [];
  const tool = defineTool({
    name: "read",
    description: "Read context",
    inputSchema: z.object({}),
    contextSchema: z.object({ tenantId: z.string() }),
    execute: (_input, ctx) => { seen.push(ctx.context); return "ok"; },
  });
  const h = await AgentHarness.create({
    contextSchema: agentContext, tools: { read: tool }, modelScripts: [callScript("read"), { text: "done" }],
  });
  try {
    await h.agent.generate("hi", { context: { tenantId: "t1", plan: "p" } });
    expect(seen).toEqual([{ tenantId: "t1" }]);
  } finally { await h.dispose(); }
});

it("omits context for a tool without contextSchema", async () => {
  const seen: boolean[] = [];
  const tool = defineTool({
    name: "read",
    description: "Read context",
    inputSchema: z.object({}),
    execute: (_input, ctx) => { seen.push("context" in ctx); return "ok"; },
  });
  const h = await AgentHarness.create({
    contextSchema: agentContext, tools: { read: tool }, modelScripts: [callScript("read"), { text: "done" }],
  });
  try {
    await h.agent.generate("hi", { context: { tenantId: "t1", plan: "p" } });
    expect(seen).toEqual([false]);
  } finally { await h.dispose(); }
});

it("fails at admission when a plugin tool's context is not satisfied", async () => {
  const backend = createMemoryBackend();
  const plugin = defineTool({
    name: "regional",
    description: "Needs a region",
    inputSchema: z.object({}),
    contextSchema: z.object({ region: z.string() }),
    execute: () => "ok",
  });
  const h = await AgentHarness.create({
    backend,
    contextSchema: agentContext,
    modelScripts: [{ text: "x" }],
    plugins: [{ id: "regional", setup: (tessar) => tessar.tools.register(plugin) }],
  });
  try {
    await expect(h.agent.generate("hi", { context: { tenantId: "t1", plan: "p" } })).rejects.toMatchObject({
      code: "InvalidData",
      details: { target: "context", tool: "regional" },
    });
    expect(await backend.threads.list()).toHaveLength(0);
    expect(h.provider.calls).toHaveLength(0);
  } finally { await h.dispose(); }
});

it("fails at admission when the Agent has no context but a tool needs one", async () => {
  const h = await AgentHarness.create({
    tools: { read: reader(z.object({ tenantId: z.string() })) },
    modelScripts: [{ text: "x" }],
  });
  try {
    await expect(h.agent.generate("hi")).rejects.toMatchObject({
      code: "InvalidData",
      details: { target: "context", tool: "read" },
    });
    expect(h.provider.calls).toHaveLength(0);
  } finally { await h.dispose(); }
});
