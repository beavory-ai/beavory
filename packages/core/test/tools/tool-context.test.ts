import { expect, it } from "vitest";
import { z } from "zod";
import { MockRuntime } from "../../src/testing/mock-runtime.js";
import { AssistantMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { createTool } from "../../src/tools/tool.js";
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
  return createTool({
    name: "read",
    description: "Read context",
    inputSchema: z.object({}),
    contextSchema,
    execute: (_input, ctx) => ({ has: "context" in ctx, context: (ctx.context ?? null) as never }),
  });
}

it("gives a tool its parsed slice of the context", async () => {
  const seen: unknown[] = [];
  const tool = createTool({
    name: "read",
    description: "Read context",
    inputSchema: z.object({}),
    contextSchema: z.object({ tenantId: z.string() }),
    execute: (_input, ctx) => { seen.push(ctx.context); return "ok"; },
  });
  const h = await MockRuntime.create({
    contextSchema: agentContext, tools: { read: tool }, modelScripts: [callScript("read"), { text: "done" }],
  });
  try {
    await h.agent.generate("hi", { context: { tenantId: "t1", plan: "p" } });
    expect(seen).toEqual([{ tenantId: "t1" }]);
  } finally { await h.dispose(); }
});

it("omits context for a tool without contextSchema", async () => {
  const seen: boolean[] = [];
  const tool = createTool({
    name: "read",
    description: "Read context",
    inputSchema: z.object({}),
    execute: (_input, ctx) => { seen.push("context" in ctx); return "ok"; },
  });
  const h = await MockRuntime.create({
    contextSchema: agentContext, tools: { read: tool }, modelScripts: [callScript("read"), { text: "done" }],
  });
  try {
    await h.agent.generate("hi", { context: { tenantId: "t1", plan: "p" } });
    expect(seen).toEqual([false]);
  } finally { await h.dispose(); }
});

it("fails at admission when a plugin tool's context is not satisfied", async () => {
  const backend = createMemoryBackend();
  const plugin = createTool({
    name: "regional",
    description: "Needs a region",
    inputSchema: z.object({}),
    contextSchema: z.object({ region: z.string() }),
    execute: () => "ok",
  });
  const h = await MockRuntime.create({
    backend,
    contextSchema: agentContext,
    modelScripts: [{ text: "x" }],
    plugins: [{ id: "regional", setup: (beavory) => beavory.tools.register(plugin) }],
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
  const h = await MockRuntime.create({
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

const needsKey = z.object({ key: z.string() });
const ask = (contextSchema?: z.ZodType) => createTool({
  payloadSchema: z.json(), responseSchema: z.json(),
  name: "ask",
  description: "Ask",
  inputSchema: z.object({}),
  contextSchema,
  execute: (_input, ctx) => ctx.suspend("question"),
});

it("checks the stored context against tools when a resume carries none", async () => {
  const backend = createMemoryBackend();
  const close = backend.close.bind(backend);
  backend.close = async () => { }; // The first Controller's dispose must leave the stored Thread for the second.
  const first = await MockRuntime.create({
    backend, contextSchema: z.object({ tenantId: z.string() }), tools: { ask: ask() }, modelScripts: [callScript("ask")],
  });
  const suspended = await first.agent.generate("hi", { context: { tenantId: "t1" } }).finally(() => first.dispose());
  const interrupt = { id: suspended.interrupt!.id, threadId: suspended.threadId };
  const second = await MockRuntime.create({
    backend, contextSchema: z.object({ tenantId: z.string() }).loose(), tools: { ask: ask(needsKey) }, modelScripts: [{ text: "done" }],
  });
  try {
    await expect(second.agent.generate({ resume: { interrupt, value: "ok" } })).rejects.toMatchObject({
      code: "InvalidData",
      details: { target: "context", tool: "ask" },
    });
    expect(second.provider.calls).toHaveLength(0);
    expect((await backend.executions.get("interrupts", interrupt.id, { threadId: interrupt.threadId }))!.status).toBe("pending");
  } finally { await second.dispose(); await close(); }
});

it("checks the stored context against tools when a failed stream is recovered", async () => {
  const backend = createMemoryBackend();
  const close = backend.close.bind(backend);
  backend.close = async () => { };
  const plain = createTool({ payloadSchema: z.json(), responseSchema: z.json(), name: "ask", description: "Ask", inputSchema: z.object({}), execute: () => "ok" });
  const first = await MockRuntime.create({
    backend, contextSchema: z.object({ tenantId: z.string() }), tools: { ask: plain }, modelScripts: [{ error: new Error("boom") }],
  });
  const failed = await first.agent.generate("hi", { context: { tenantId: "t1" } }).finally(() => first.dispose());
  expect(failed.status).toBe("failed");
  const second = await MockRuntime.create({
    backend, contextSchema: z.object({ tenantId: z.string() }).loose(), tools: { ask: ask(needsKey) }, modelScripts: [{ text: "ok" }],
  });
  try {
    const recover = { threadId: failed.threadId, streamId: failed.streamId };
    await expect(second.agent.generate({ recover })).rejects.toMatchObject({ code: "InvalidData", details: { target: "context", tool: "ask" } });
    expect(second.provider.calls).toHaveLength(0);
    // The rejection left the failed stream as it was: a context the tool accepts recovers it.
    const recovered = await second.agent.generate({ recover }, { context: { tenantId: "t1", key: "k" } });
    expect(recovered).toMatchObject({ status: "completed", streamId: failed.streamId });
    expect(second.provider.calls).toHaveLength(1);
  } finally { await second.dispose(); await close(); }
});

it("reports a start-input admission failure on the stream without creating a Thread", async () => {
  const backend = createMemoryBackend();
  const h = await MockRuntime.create({ backend, tools: { ask: ask(needsKey) }, modelScripts: [{ text: "x" }] });
  try {
    const stream = h.agent.stream("hi");
    // The iterator ends without throwing; the failure arrives as a stream.error event.
    const events: any[] = [];
    for await (const event of stream) events.push(event);
    const error = events.find((event) => event.type === "stream.error");
    expect(error.payload.error).toMatchObject({ code: "InvalidData", details: { target: "context", tool: "ask" } });
    expect(events.map((event) => event.type)).not.toContain("model.start");
    expect(await backend.threads.list()).toHaveLength(0);
    expect(h.provider.calls).toHaveLength(0);
  } finally { await h.dispose(); }
});

it("fails the tool call when its context no longer parses at tool start", async () => {
  // Admission already parsed once, so a schema that rejects its second parse reaches the tool-start check.
  let parses = 0;
  const tool = createTool({
    name: "flaky",
    description: "Flaky",
    inputSchema: z.object({}),
    contextSchema: z.unknown().refine(() => ++parses === 1),
    execute: () => "ok",
  });
  const ends: any[] = [];
  const h = await MockRuntime.create({
    tools: { flaky: tool },
    modelScripts: [callScript("flaky"), { text: "done" }],
    plugins: [{ id: "ends", setup: (beavory) => { beavory.hook("tool.end", (event) => { ends.push(event); }); } }],
  });
  try {
    await h.agent.generate("hi", { context: { tenantId: "t1" } });
    expect(ends).toHaveLength(1);
    expect(ends[0].payload.status).toBe("failed");
    expect(ends[0].payload.error).toMatchObject({ code: "InvalidData", details: { target: "context", tool: "flaky" } });
  } finally { await h.dispose(); }
});
