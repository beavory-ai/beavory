import { expect, it } from "vitest";
import { z } from "zod";
import { MockRuntime } from "../../src/testing/mock-runtime.js";
import { AssistantMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { createTool } from "../../src/tools/tool.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import type { Plugin } from "../../src/plugins/context.js";

const schema = z.object({ tenantId: z.string(), plan: z.enum(["free", "pro"]).default("free") });
const ask = createTool({
  payloadSchema: z.json(), responseSchema: z.json(),
  name: "ask",
  description: "Ask",
  inputSchema: z.object({}),
  execute: (_input, context) => context.suspend("question"),
});
const askCall = {
  response: {
    message: MessageCodec.encode(
      new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "call-0", arguments: {} }]),
    ),
  },
};

function observer(seen: unknown[], events: string[] = ["turn.start"]): Plugin {
  return {
    id: "context-observer",
    setup(beavory) {
      for (const name of events) beavory.hook(name as "turn.start", (_event, context) => { seen.push(context.context); });
    },
  };
}

async function suspended(h: MockRuntime) {
  const outcome = await h.agent.generate("hi", { context: { tenantId: "t1" } });
  return { threadId: outcome.threadId, streamId: outcome.streamId, interruptId: outcome.interrupt!.id };
}

it("rejects invalid context before a Thread exists", async () => {
  const backend = createMemoryBackend();
  const h = await MockRuntime.create({ backend, contextSchema: schema, modelScripts: [{ text: "x" }] });
  try {
    await expect(h.agent.generate("hi", { context: { tenantId: 1 } as never })).rejects.toMatchObject({
      code: "InvalidData",
      details: { target: "context" },
    });
    expect((await backend.threads.list())).toHaveLength(0);
    expect(h.provider.calls).toHaveLength(0);
  } finally { await h.dispose(); }
});

it("stores the parsed context and hands it to hooks", async () => {
  const seen: unknown[] = [];
  const h = await MockRuntime.create({ contextSchema: schema, modelScripts: [{ text: "x" }], plugins: [observer(seen)] });
  try {
    await h.agent.generate("hi", { context: { tenantId: "t1" } });
    expect(seen).toEqual([{ tenantId: "t1", plan: "free" }]);
  } finally { await h.dispose(); }
});

it("keeps context across suspend and resume in a new Controller", async () => {
  const backend = createMemoryBackend();
  const close = backend.close.bind(backend);
  backend.close = async () => { }; // The first Controller's dispose must leave the stored Thread for the second.
  const seen: unknown[] = [];
  // Both Controllers register the same plugins: a continuation only runs the handlers its manifest lists.
  const first = await MockRuntime.create({
    backend, contextSchema: schema, tools: { ask }, modelScripts: [askCall], plugins: [observer(seen)],
  });
  const target = await suspended(first).finally(() => first.dispose());
  seen.length = 0;
  const second = await MockRuntime.create({
    backend, contextSchema: schema, tools: { ask }, modelScripts: [{ text: "done" }], plugins: [observer(seen)],
  });
  try {
    await second.agent.generate({
      resume: { interrupt: { id: target.interruptId, threadId: target.threadId }, value: "ok" },
    });
    expect(seen).toEqual([{ tenantId: "t1", plan: "free" }]);
  } finally { await second.dispose(); await close(); }
});

it("keeps context on recover", async () => {
  const seen: unknown[] = [];
  const h = await MockRuntime.create({
    contextSchema: schema,
    modelScripts: [{ error: new Error("boom") }, { text: "ok" }],
    plugins: [observer(seen, ["model.start"])],
  });
  try {
    const failed = await h.agent.generate("hi", { context: { tenantId: "t1" } });
    expect(failed.status).toBe("failed");
    seen.length = 0;
    await h.agent.generate({ recover: { threadId: failed.threadId, streamId: failed.streamId } });
    expect(seen).toEqual([{ tenantId: "t1", plan: "free" }]);
  } finally { await h.dispose(); }
});

it("replaces context on a continuation", async () => {
  const seen: unknown[] = [];
  const h = await MockRuntime.create({
    contextSchema: schema, tools: { ask }, modelScripts: [askCall, { text: "done" }], plugins: [observer(seen)],
  });
  try {
    const target = await suspended(h);
    seen.length = 0;
    await h.agent.generate(
      { resume: { interrupt: { id: target.interruptId, threadId: target.threadId }, value: "ok" } },
      { context: { tenantId: "t2" } },
    );
    expect(seen).toEqual([{ tenantId: "t2", plan: "free" }]);
  } finally { await h.dispose(); }
});

it("leaves stored context untouched when a continuation's context is invalid", async () => {
  const seen: unknown[] = [];
  const h = await MockRuntime.create({
    contextSchema: schema, tools: { ask }, modelScripts: [askCall, { text: "done" }], plugins: [observer(seen)],
  });
  try {
    const target = await suspended(h);
    seen.length = 0;
    const resume = { resume: { interrupt: { id: target.interruptId, threadId: target.threadId }, value: "ok" } };
    await expect(h.agent.generate(resume, { context: {} as never })).rejects.toMatchObject({
      code: "InvalidData",
      details: { target: "context", issues: expect.any(Array) },
    });
    expect((await h.backend.executions.get("interrupts", target.interruptId, { threadId: target.threadId }))!.status).toBe("pending");
    await h.agent.generate(resume);
    expect(seen).toEqual([{ tenantId: "t1", plan: "free" }]);
  } finally { await h.dispose(); }
});

it("clears context at finish", async () => {
  const h = await MockRuntime.create({ contextSchema: schema, modelScripts: [{ text: "x" }] });
  try {
    const outcome = await h.agent.generate("hi", { context: { tenantId: "t1" } });
    expect((await h.checkpoint(outcome.threadId)).execution).toBeNull();
  } finally { await h.dispose(); }
});

it("rejects a non-JSON context output", async () => {
  // The input is JSON, so the Agent can describe it; the output is a Date, which an execution cannot store.
  const h = await MockRuntime.create({ contextSchema: z.object({ at: z.string().transform(value => new Date(value)) }), modelScripts: [{ text: "x" }] });
  try {
    await expect(h.agent.generate("hi", { context: { at: "2026-01-01" } })).rejects.toMatchObject({
      code: "InvalidData",
      details: { target: "context", issues: expect.any(Array) },
    });
  } finally { await h.dispose(); }
});

it("passes context through Session followUp", async () => {
  const seen: unknown[] = [];
  const h = await MockRuntime.create({ contextSchema: schema, modelScripts: [{ text: "x" }], plugins: [observer(seen)] });
  try {
    const session = await h.controller.createSession();
    await session.thread.create();
    await expect(session.followUp("hi", { context: { tenantId: 1 } as never })).rejects.toMatchObject({
      code: "InvalidData",
    });
    expect(session.followUp.count()).toBe(0);
    await expect(session.followUp("hi")).rejects.toMatchObject({ code: "InvalidData" });
    expect(session.followUp.count()).toBe(0);
    await session.followUp("hi", { context: { tenantId: "t1" } });
    await expect.poll(() => seen).toEqual([{ tenantId: "t1", plan: "free" }]);
  } finally { await h.dispose(); }
});

it("accepts JSON context without a schema", async () => {
  const seen: unknown[] = [];
  const h = await MockRuntime.create({ modelScripts: [{ text: "x" }, { text: "y" }], plugins: [observer(seen)] });
  try {
    await h.agent.generate("hi", { context: { a: 1 } });
    await h.agent.generate("hi");
    await expect(h.agent.generate("hi", { context: { f: () => 1 } as never })).rejects.toMatchObject({
      code: "InvalidData",
      details: { target: "context", issues: ["value: expected JSON data"] },
    });
    await expect(h.agent.generate("hi", { context: [1] as never })).rejects.toMatchObject({
      details: { target: "context", issues: ["value: expected object"] },
    });
    expect(seen).toEqual([{ a: 1 }, null]);
  } finally { await h.dispose(); }
});

it("keeps context for the end hooks of a completed and a cancelled run", async () => {
  const seen: unknown[] = [];
  const h = await MockRuntime.create({
    contextSchema: schema, tools: { ask }, modelScripts: [{ text: "x" }, askCall],
    plugins: [observer(seen, ["turn.end", "stream.end"])],
  });
  try {
    await h.agent.generate("hi", { context: { tenantId: "t1" } });
    expect(seen).toEqual(Array(2).fill({ tenantId: "t1", plan: "free" }));
    seen.length = 0;
    const target = await suspended(h);
    await h.agent.cancel(target.threadId, target.streamId, "stop");
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen).toEqual(seen.map(() => ({ tenantId: "t1", plan: "free" })));
  } finally { await h.dispose(); }
});
