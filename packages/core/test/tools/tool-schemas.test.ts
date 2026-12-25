import { expect, it } from "vitest";
import { z } from "zod";
import { MockRuntime } from "../../src/testing/mock-runtime.js";
import { AssistantMessage, HumanMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { defineTool, ToolSuspension, type Tool } from "../../src/tools/tool.js";
import { defineInterruption } from "../../src/engine/interrupt.js";
import { ToolDecision } from "../../src/events/type.js";
import type { Plugin } from "../../src/plugins/context.js";

const call = {
  response: {
    message: MessageCodec.encode(
      new AssistantMessage([{ type: "tool-call", toolName: "t", toolCallId: "call-0", arguments: {} }]),
    ),
  },
};
const input = [MessageCodec.encode(new HumanMessage("go"))];
const base = { name: "t", description: "T", inputSchema: z.object({}) };
const toolPlugin = (tool: Tool): Plugin => ({ id: "tools", setup: (beavory) => beavory.tools.register(tool) });

async function start(tool: Tool) {
  const h = await MockRuntime.create({ plugins: [toolPlugin(tool)], modelScripts: [call, { text: "done" }] });
  const thread = await h.createThread();
  const events = await h.collect(h.admit({ kind: "input", threadId: thread.id, input, model: h.provider.ref }));
  const end = events.find((e) => e.type === "tool.end")?.payload as { status: string; error?: { code: string; details?: any } } | undefined;
  const pending = events.find((e) => e.type === "stream.suspended")?.payload.interrupt;
  return { h, thread, events, end, pending };
}
const resume = (h: MockRuntime, threadId: string, interruptId: string, value: unknown) =>
  h.collect(h.admit({ kind: "resume", threadId, interruptId, value: value as never }));

it("validates progress and orders it before tool.end", async () => {
  const { h, events } = await start(
    defineTool({ ...base, progressSchema: z.object({ pct: z.number() }), execute: (_i, ctx) => { (ctx as any).progress({ pct: 50 }); return "ok"; } }),
  );
  try {
    expect(events.map((e) => e.type).filter((t) => ["tool.start", "tool.progress", "tool.end"].includes(t))).toEqual(["tool.start", "tool.progress", "tool.end"]);
  } finally { await h.dispose(); }
});

it("fails the tool on invalid progress", async () => {
  const { h, end } = await start(
    defineTool({ ...base, progressSchema: z.object({ pct: z.number() }), execute: (_i, ctx) => { (ctx as any).progress({ pct: "x" }); return "ok"; } }),
  );
  try {
    expect(end).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "progress" } } });
  } finally { await h.dispose(); }
});

it("drops progress after the tool settled", async () => {
  const order: string[] = [];
  let late: { threw: boolean } | undefined;
  const watcher: Plugin = {
    id: "watcher",
    setup: (beavory) => {
      beavory.hook("tool.progress", () => { order.push("progress"); });
      beavory.hook("tool.end", () => { order.push("end"); });
    },
  };
  const tool = defineTool({
    ...base,
    progressSchema: z.object({ pct: z.number() }),
    execute: (_i, ctx) => {
      setTimeout(() => {
        try { (ctx as any).progress({ pct: 1 }); late = { threw: false }; } catch { late = { threw: true }; }
      }, 5);
      return "ok";
    },
  });
  const h = await MockRuntime.create({ plugins: [toolPlugin(tool), watcher], modelScripts: [call, { text: "done" }] });
  try {
    const thread = await h.createThread();
    await h.collect(h.admit({ kind: "input", threadId: thread.id, input, model: h.provider.ref }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(late).toEqual({ threw: false });
    expect(order).toEqual(["end"]);
  } finally { await h.dispose(); }
});

it("fails a returned ToolSuspension whose payload breaks the payload rule", async () => {
  const bare = await start(defineTool({ ...base, responseSchema: z.string(), execute: () => new ToolSuspension({ x: 1 }) }));
  try {
    expect(bare.end).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "payload" } } });
  } finally { await bare.h.dispose(); }
  const typed = await start(defineTool({
    ...base, payloadSchema: z.object({ a: z.number() }), responseSchema: z.string(), execute: () => new ToolSuspension({ a: "x" }),
  }));
  try {
    expect(typed.end).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "payload" } } });
  } finally { await typed.h.dispose(); }
  const empty = await start(defineTool({ ...base, responseSchema: z.string(), execute: () => new ToolSuspension(null) }));
  try { expect(empty.pending!.payload).toBeNull(); } finally { await empty.h.dispose(); }
});

it("does not wait for a slow progress handler when an abort lands after execute returned", async () => {
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const watcher: Plugin = {
    id: "slow",
    setup: (beavory) => beavory.hook("tool.progress", () => { reached.resolve(); return gate.promise; }),
  };
  const tool = defineTool({
    ...base,
    progressSchema: z.object({ pct: z.number() }),
    execute: (_i, ctx) => { (ctx as any).progress({ pct: 1 }); return "ok"; },
  });
  const h = await MockRuntime.create({ plugins: [toolPlugin(tool), watcher], modelScripts: [call, { text: "done" }] });
  try {
    const stream = h.agent.stream("go");
    const done = (async () => { for await (const _ of stream) { /* drain */ } })().catch(() => undefined);
    await reached.promise;
    await new Promise((resolve) => setTimeout(resolve, 10));
    await Promise.race([h.agent.abort(stream.id!), new Promise((_, reject) => setTimeout(() => reject(new Error("abort waited for the handler")), 2000))]);
    expect((await h.backend.executions.get("streams", stream.id!))!.status).toBe("cancelled");
    gate.resolve();
    await done;
  } finally { gate.resolve(); await h.dispose(); }
});

it("has no progress without progressSchema", async () => {
  const seen: boolean[] = [];
  const { h } = await start(defineTool({ ...base, execute: (_i, ctx) => { seen.push("progress" in ctx); return "ok"; } }));
  try { expect(seen).toEqual([false]); } finally { await h.dispose(); }
});

it("validates the suspend payload", async () => {
  const make = (amount: unknown) => defineTool({
    ...base,
    payloadSchema: z.object({ amount: z.number() }),
    responseSchema: z.string(),
    execute: (_i, ctx) => ctx.suspend({ amount } as never),
  });
  const ok = await start(make(5));
  try { expect(ok.pending).toMatchObject({ payload: { amount: 5 } }); } finally { await ok.h.dispose(); }
  const bad = await start(make("5"));
  try { expect(bad.end).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "payload" } } }); } finally { await bad.h.dispose(); }
});

it("stores null and rejects an argument without payloadSchema", async () => {
  const none = await start(defineTool({ ...base, responseSchema: z.string(), execute: (_i, ctx) => ctx.suspend() }));
  try { expect(none.pending!.payload).toBeNull(); } finally { await none.h.dispose(); }
  const arg = await start(defineTool({ ...base, responseSchema: z.string(), execute: (_i, ctx) => (ctx.suspend as any)({ x: 1 }) }));
  try {
    expect(arg.end).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "payload" } } });
    expect(arg.end!.error!.details.issues.join()).toContain("payloadSchema");
  } finally { await arg.h.dispose(); }
});

it("rejects an invalid resume value before anything changes", async () => {
  const { h, thread, pending } = await start(
    defineTool({ ...base, responseSchema: z.object({ approved: z.boolean() }), execute: (_i, ctx) => ctx.suspend() }),
  );
  try {
    await expect(resume(h, thread.id, pending!.id, { approved: "yes" })).rejects.toMatchObject({
      code: "InvalidData",
      details: { target: "response" },
    });
    expect((await h.queries.getRecord("interrupts", thread.id, pending!.id))!.status).toBe("pending");
  } finally { await h.dispose(); }
});

it("blocks resume after payloadSchema changed", async () => {
  const make = (payloadSchema: z.ZodType) => defineTool({
    ...base, payloadSchema, responseSchema: z.string(), execute: (_i, ctx) => ctx.suspend({ a: 1 } as never),
  });
  const plugin = (schema: z.ZodType): Plugin => ({ id: "tools", setup: (beavory) => beavory.tools.register(make(schema)) });
  const h = await MockRuntime.create({ plugins: [plugin(z.object({ a: z.number() }))], modelScripts: [call, { text: "done" }] });
  try {
    const thread = await h.createThread();
    const events = await h.collect(h.admit({ kind: "input", threadId: thread.id, input, model: h.provider.ref }));
    const pending = events.find((e) => e.type === "stream.suspended")!.payload.interrupt!;
    await h.registry.detach("tools");
    await h.registry.attach(plugin(z.object({ a: z.number(), b: z.number().optional() })));
    await expect(resume(h, thread.id, pending.id, "x")).rejects.toMatchObject({ code: "ResumeIncompatible" });
  } finally { await h.dispose(); }
});

it("fails a suspend from a tool without responseSchema", async () => {
  const viaContext = await start(defineTool({ ...base, execute: (_i, ctx) => (ctx as unknown as { suspend(): ToolSuspension }).suspend() }));
  try {
    expect(viaContext.end).toMatchObject({ status: "failed", error: { code: "InvalidConfiguration" } });
    expect(viaContext.pending).toBeUndefined();
  } finally { await viaContext.h.dispose(); }
  const returned = await start(defineTool({ ...base, execute: () => new ToolSuspension(null) }));
  try {
    expect(returned.end).toMatchObject({ status: "failed", error: { code: "InvalidConfiguration" } });
  } finally { await returned.h.dispose(); }
});

it("requires responseSchema for a resumable tool", () => {
  expect(() => defineTool({ ...base, execute: () => "ok", resume: () => "ok" } as never)).toThrowError(
    expect.objectContaining({ code: "InvalidConfiguration" }),
  );
});

it("decision interruptions without payloadSchema store null", async () => {
  const pause = defineInterruption({
    id: "pause", version: 1, responseSchema: z.boolean(), resolve: () => ToolDecision.allow(),
  });
  const plugin: Plugin = {
    id: "pauser",
    setup: (beavory) => {
      beavory.interruptions.register(pause);
      beavory.hook("stream.before", (_event, context) => context.suspend(pause));
    },
  };
  const h = await MockRuntime.create({ plugins: [plugin], modelScripts: [{ text: "x" }] });
  try {
    const thread = await h.createThread();
    const events = await h.collect(h.admit({ kind: "input", threadId: thread.id, input, model: h.provider.ref }));
    expect(events.find((e) => e.type === "stream.suspended")!.payload.interrupt!.payload).toBeNull();
  } finally { await h.dispose(); }
});
