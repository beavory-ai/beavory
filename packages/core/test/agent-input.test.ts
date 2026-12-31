import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  Agent,
  AssistantMessage,
  Controller,
  MessageCodec,
  BeavoryError,
  createTool,
  errorFromInfo,
  stream as events,
  tool as toolEvents,
  type JsonObject,
  type Plugin,
  type Stream,
  type StreamEvent,
} from "../src/index.js";
import { MockModel, type MockModelScript } from "../src/testing/mock-model.js";

const ask = createTool({
  payloadSchema: z.json(),
  name: "ask",
  description: "Ask",
  inputSchema: z.object({}),
  responseSchema: z.string(),
  execute: (_input, context) => context.suspend({ question: "Choose" }),
});
/** A tool whose external acknowledgement is lost, so its outcome is unknown. */
const write = createTool({
  name: "write",
  description: "Write",
  inputSchema: z.object({}),
  execute: () => {
    throw new BeavoryError("StorageUnavailable", "lost external acknowledgement");
  },
});
function call(name: string, toolCallId = "call"): MockModelScript {
  return {
    response: {
      message: MessageCodec.encode(
        new AssistantMessage([{ type: "tool-call", toolName: name, toolCallId, arguments: {} }]),
      ),
    },
  };
}
function agentWith(scripts: MockModelScript[] = [call("ask"), { text: "done" }]) {
  const model = new MockModel(scripts);
  // These tests read untyped events (StreamEvent), so they resume through the untyped Agent.
  const agent: Agent = new Agent({ id: randomUUID(), model, tools: { ask, write } });
  return { model, agent };
}
async function controlled(agent: Agent, plugins: Plugin[] = []) {
  const controller = new Controller({ id: randomUUID(), agent, plugins });
  await controller.initialize();
  return controller;
}
async function collect(stream: Stream): Promise<StreamEvent[]> {
  const result: StreamEvent[] = [];
  for await (const event of stream) {
    if (event.type === events.error) throw errorFromInfo(event.payload.error);
    result.push(event);
  }
  return result;
}
function end(list: readonly StreamEvent[]) {
  const last = list.findLast((event) => event.type === events.end);
  if (last?.type !== events.end) throw new Error("No stream.end");
  return last.payload;
}
function toolText(model: MockModel) {
  return model.calls.at(-1)!.messages.find((message) => message.role === "tool")!.content;
}

it("resumes through stream({ resume })", async () => {
  const { agent, model } = agentWith();
  try {
    const first = agent.stream("ask");
    const suspended = (await collect(first)).find((event) => event.type === events.suspended);
    if (suspended?.type !== events.suspended) throw new Error("No suspension");
    const interrupt = suspended.payload.interrupt!;
    const resumed = agent.stream({ resume: { interrupt, value: "chosen" } });
    expect(end(await collect(resumed)).status).toBe("completed");
    expect(resumed.id).toBe(first.id);
    expect(toolText(model)).toEqual([{ type: "text", text: "chosen" }]);
  } finally {
    await agent.shutdown();
  }
});

it("resumes through generate({ resume })", async () => {
  const { agent, model } = agentWith();
  try {
    const suspended = await agent.generate("ask");
    const outcome = await agent.generate({ resume: { interrupt: suspended.interrupt!, value: "chosen" } });
    expect(outcome).toMatchObject({ status: "completed", streamId: suspended.streamId });
    expect(toolText(model)).toEqual([{ type: "text", text: "chosen" }]);
  } finally {
    await agent.shutdown();
  }
});

it("recovers through generate({ recover }) on a Controller-bound Agent", async () => {
  const { agent } = agentWith([call("write")]);
  const controller = await controlled(agent);
  try {
    const interrupted = await agent.generate("write");
    expect(interrupted.status).toBe("interrupted");
    const outcome = await agent.generate({
      recover: { threadId: interrupted.threadId, streamId: interrupted.streamId },
    });
    expect(outcome).toMatchObject({
      status: "cancelled",
      reason: "ToolOutcomeUnknown",
      streamId: interrupted.streamId,
    });
  } finally {
    await controller.dispose();
  }
});

it("rejects recover on a standalone Agent", async () => {
  const { agent } = agentWith();
  try {
    expect(() => agent.stream({ recover: { threadId: "t", streamId: "s" } })).toThrow(
      expect.objectContaining({ code: "RecoveryUnsupported" }),
    );
    await expect(agent.generate({ recover: { threadId: "t", streamId: "s" } })).rejects.toMatchObject({
      code: "RecoveryUnsupported",
    });
  } finally {
    await agent.shutdown();
  }
});

it("rejects id with a continuation and a continuation with both keys", async () => {
  const { agent } = agentWith();
  const controller = await controlled(agent);
  try {
    const suspended = await agent.generate("ask");
    const resume = { interrupt: suspended.interrupt!, value: "chosen" };
    const recover = { threadId: suspended.threadId, streamId: suspended.streamId };
    expect(() => agent.stream({ resume }, { id: "new" } as never)).toThrow(
      expect.objectContaining({ code: "InvalidConfiguration" }),
    );
    expect(() => agent.stream({ recover }, { id: "new" } as never)).toThrow(
      expect.objectContaining({ code: "InvalidConfiguration" }),
    );
    expect(() => agent.stream({ resume, recover } as never)).toThrow(
      expect.objectContaining({ code: "InvalidConfiguration" }),
    );
    const streams = await controller.backend.executions.listRecords("streams", suspended.threadId);
    expect(streams.map((stream) => [stream.id, stream.status])).toEqual([[suspended.streamId, "suspended"]]);
  } finally {
    await controller.dispose();
  }
});

it("rejects unknown limit keys", async () => {
  const { agent } = agentWith();
  try {
    expect(() => agent.stream("ask", { limits: { maxTurn: 3 } as never })).toThrow(
      expect.objectContaining({ code: "InvalidConfiguration" }),
    );
    const suspended = await agent.generate("ask");
    expect(() =>
      agent.stream({ resume: { interrupt: suspended.interrupt!, value: "chosen" } }, { limits: { maxTurn: 3 } as never }),
    ).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  } finally {
    await agent.shutdown();
  }
});

it("passes context to hooks on a resumed segment", async () => {
  const { agent } = agentWith();
  const seen: unknown[] = [];
  const controller = await controlled(agent, [{
    id: "context-observer",
    setup(plugin) {
      plugin.hook(events.resumed, (_event, context) => { seen.push(context.context); });
    },
  }]);
  try {
    const suspended = await agent.generate("ask", { context: { tenant: "start" } });
    const context: JsonObject = { tenant: "resumed" };
    const outcome = await agent.generate({ resume: { interrupt: suspended.interrupt!, value: "chosen" } }, { context });
    expect(outcome.status).toBe("completed");
    expect(seen).toEqual([context]);
  } finally {
    await controller.dispose();
  }
});

it("applies limits given on a continuation", async () => {
  const { agent, model } = agentWith();
  try {
    const suspended = await agent.generate("ask");
    const outcome = await agent.generate(
      { resume: { interrupt: suspended.interrupt!, value: "chosen" } },
      { limits: { maxTurns: 1 } },
    );
    expect(outcome).toMatchObject({ status: "stopped", reason: "MaxTurns" });
    expect(model.calls).toHaveLength(1);
  } finally {
    await agent.shutdown();
  }
});

it.each([false, true])("applies model and modelOptions given on a resume and keeps them (Controller: %s)", async (bound) => {
  const { agent, model } = agentWith([call("ask", "one"), call("ask", "two"), { text: "done" }]);
  const controller = bound ? await controlled(agent) : undefined;
  try {
    const first = await agent.generate("ask");
    const second = await agent.generate(
      { resume: { interrupt: first.interrupt!, value: "one" } },
      { model: "alternate", modelOptions: { temperature: 0.5 } },
    );
    expect(second.status).toBe("suspended");
    const done = await agent.generate({ resume: { interrupt: second.interrupt!, value: "two" } });
    expect(done.status).toBe("completed");
    expect(model.calls.map((request) => request.model.modelId)).toEqual(["mock-model", "alternate", "alternate"]);
    expect(model.calls.map((request) => request.options)).toEqual([{}, { temperature: 0.5 }, { temperature: 0.5 }]);
  } finally {
    await (controller ? controller.dispose() : agent.shutdown());
  }
});

it("applies a model given on a recover of a waiting execution", async () => {
  const { agent, model } = agentWith();
  const controller = await controlled(agent);
  try {
    const first = await agent.generate("ask");
    const recovered = await agent.generate(
      { recover: { threadId: first.threadId, streamId: first.streamId } },
      { model: "alternate" },
    );
    expect(recovered.status).toBe("suspended");
    expect((await agent.generate({ resume: { interrupt: recovered.interrupt!, value: "chosen" } })).status).toBe("completed");
    expect(model.calls.map((request) => request.model.modelId)).toEqual(["mock-model", "alternate"]);
  } finally {
    await controller.dispose();
  }
});

it("keeps limits given on a recover of a waiting execution", async () => {
  const { agent, model } = agentWith();
  const controller = await controlled(agent);
  try {
    const first = await agent.generate("ask");
    const recovered = await agent.generate(
      { recover: { threadId: first.threadId, streamId: first.streamId } },
      { limits: { maxTurns: 1 } },
    );
    const outcome = await agent.generate({ resume: { interrupt: recovered.interrupt!, value: "chosen" } });
    expect(outcome).toMatchObject({ status: "stopped", reason: "MaxTurns" });
    expect(model.calls).toHaveLength(1);
  } finally {
    await controller.dispose();
  }
});

it("a recover of a waiting execution without overrides commits no checkpoint", async () => {
  const { agent } = agentWith();
  const controller = await controlled(agent);
  try {
    const first = await agent.generate("ask");
    const revision = (await controller.queries.requireThread(first.threadId)).revision;
    for (const options of [undefined, { limits: {} }, { limits: { maxTurns: undefined } }]) {
      const recovered = await agent.generate({ recover: { threadId: first.threadId, streamId: first.streamId } }, options);
      expect(recovered.status).toBe("suspended");
    }
    expect((await controller.queries.requireThread(first.threadId)).revision).toBe(revision);
  } finally {
    await controller.dispose();
  }
});

it("rejects a standalone continuation model without an executable instance", async () => {
  const { agent } = agentWith();
  try {
    const first = await agent.generate("ask");
    expect(() =>
      agent.stream(
        { resume: { interrupt: first.interrupt!, value: "chosen" } },
        { model: { providerId: "mock", connectionId: "other", modelId: "x" } },
      ),
    ).toThrow(expect.objectContaining({ code: "MissingProvider" }));
  } finally {
    await agent.shutdown();
  }
});

it("rejects malformed inputs synchronously", async () => {
  const { agent } = agentWith();
  try {
    expect(() => agent.stream(null as never)).toThrow(expect.objectContaining({ code: "InvalidMessage" }));
    expect(() => agent.stream({ resume: { interrupt: { id: "i", threadId: "t" } } } as never)).toThrow(
      expect.objectContaining({ code: "InvalidConfiguration" }),
    );
    expect(() => agent.stream({ resume: { interrupt: { id: "i", threadId: "t" }, value: undefined } } as never)).toThrow(
      expect.objectContaining({ code: "InvalidConfiguration" }),
    );
    // Plain JS may pass null for the options of a start or a continuation.
    expect(() => agent.stream("ask", null as never)).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
    expect(() => agent.stream({ recover: { threadId: "t", streamId: "s" } }, null as never)).toThrow(
      expect.objectContaining({ code: "InvalidConfiguration" }),
    );
  } finally {
    await agent.shutdown();
  }
});

/** A tool that blocks until released, so a stream can be aborted while it runs. */
function blockingTool() {
  const running = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  const tool = createTool({
    name: "block",
    description: "Block",
    inputSchema: z.object({}),
    execute: async () => {
      running.resolve();
      return release.promise;
    },
  });
  return { tool, running: running.promise, release: release.resolve };
}

it("abort resolves after the cancelled stream is committed", async () => {
  const blocker = blockingTool();
  const model = new MockModel([call("block"), { text: "done" }]);
  const agent = new Agent({ id: randomUUID(), model, tools: { block: blocker.tool } });
  const controller = await controlled(agent);
  try {
    const stream = agent.stream("go");
    const done = collect(stream);
    await blocker.running;
    await agent.abort(stream.id!);
    const record = await controller.backend.executions.get("streams", stream.id!);
    expect(record).toMatchObject({ status: "cancelled" });
    expect(end(await done).status).toBe("cancelled");
  } finally {
    blocker.release("late");
    await controller.dispose();
  }
});

it("abort resolves after a standalone stream delivered its cancelled end", async () => {
  const blocker = blockingTool();
  const model = new MockModel([call("block"), { text: "done" }]);
  const agent = new Agent({ id: randomUUID(), model, tools: { block: blocker.tool } });
  try {
    const stream = agent.stream("go");
    const events: StreamEvent[] = [];
    const done = (async () => {
      for await (const event of stream) events.push(event);
    })();
    await blocker.running;
    await agent.abort(stream.id!);
    expect(end(events).status).toBe("cancelled");
    await done;
  } finally {
    blocker.release("late");
    await agent.shutdown();
  }
});

it("abort racing completion resolves with whatever committed", async () => {
  const blocker = blockingTool();
  const model = new MockModel([call("block"), { text: "done" }]);
  const agent = new Agent({ id: randomUUID(), model, tools: { block: blocker.tool } });
  const controller = await controlled(agent);
  try {
    const stream = agent.stream("go");
    const done = collect(stream);
    await blocker.running;
    blocker.release("fast");
    // AlreadyTerminal is allowed: the run may have finished and been released before abort looked it up.
    await agent.abort(stream.id!).catch((error) => {
      expect(error).toMatchObject({ code: "AlreadyTerminal" });
    });
    const record = await controller.backend.executions.get("streams", stream.id!);
    expect(["completed", "cancelled", "suspended"]).toContain(record!.status);
    await done;
  } finally {
    await controller.dispose();
  }
});

it("abort of an ended execution rejects AlreadyTerminal, and of an unknown or out-of-scope one StreamNotFound", async () => {
  const agent = new Agent({ id: randomUUID(), model: new MockModel([{ text: "done" }]) });
  const controller = await controlled(agent);
  try {
    const ended = await agent.generate("go", { scope: { tenant: "a" } });
    await expect(agent.abort(ended.streamId)).rejects.toMatchObject({ code: "AlreadyTerminal" });
    await expect(agent.abort(ended.streamId, { scope: { tenant: "a" } })).rejects.toMatchObject({ code: "AlreadyTerminal" });
    await expect(agent.abort(ended.streamId, { scope: { tenant: "b" } })).rejects.toMatchObject({ code: "StreamNotFound" });
    await expect(agent.abort("missing")).rejects.toMatchObject({ code: "StreamNotFound" });
  } finally {
    await controller.dispose();
  }
});

it("abort called by a tool of the same stream still commits the cancellation", async () => {
  let controller!: Controller;
  const self = createTool({
    name: "self",
    description: "Self",
    inputSchema: z.object({}),
    execute: async (_input, context) => {
      await agent.abort(context.streamId);
      return "late";
    },
  });
  const model = new MockModel([call("self"), { text: "done" }]);
  const agent = new Agent({ id: randomUUID(), model, tools: { self } });
  controller = await controlled(agent);
  try {
    const stream = agent.stream("go");
    const events = await collect(stream);
    expect(end(events).status).toBe("cancelled");
    expect(await controller.backend.executions.get("streams", stream.id!)).toMatchObject({ status: "cancelled" });
  } finally {
    await controller.dispose();
  }
});

it("abort called from a hook of the same stream does not wait for itself", async () => {
  const blocker = blockingTool();
  const model = new MockModel([call("block"), { text: "done" }]);
  const agent = new Agent({ id: randomUUID(), model, tools: { block: blocker.tool } });
  let aborted: Promise<void> | undefined;
  const controller = await controlled(agent, [{
    id: "abort-in-hook",
    setup(plugin) {
      plugin.hook(events.started, async (event) => {
        // Reaches the stream once it is admitted; the hook returns only after abort resolves.
        await new Promise((resolve) => setTimeout(resolve, 20));
        aborted = agent.abort(event.streamId!);
        await aborted;
      });
    },
  }]);
  try {
    const stream = agent.stream("go");
    const events = await collect(stream);
    await aborted;
    expect(end(events).status).toBe("cancelled");
  } finally {
    blocker.release("late");
    await controller.dispose();
  }
});

it("a stream.error handler awaiting abort does not wait for itself", async () => {
  const model = new MockModel([{ text: "done" }]);
  const agent = new Agent({ id: randomUUID(), model });
  let settled = false;
  const controller = await controlled(agent, [{
    id: "fail-and-abort",
    setup(plugin) {
      plugin.hook(events.error, async (event) => {
        await agent.abort(event.streamId!).catch(() => undefined);
        settled = true;
      });
      plugin.hook(events.started, () => {
        throw new BeavoryError("StorageUnavailable", "boom");
      });
    },
  }]);
  try {
    await Promise.race([
      collect(agent.stream("go")).catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    expect(settled).toBe(true);
  } finally {
    await controller.dispose();
  }
});

it("abort during a slow tool.progress handler resolves after the commit", async () => {
  const gate = Promise.withResolvers<void>();
  const running = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  const progress = createTool({
    progressSchema: z.json(),
    name: "progress",
    description: "Progress",
    inputSchema: z.object({}),
    execute: async (_input, context) => {
      context.progress({ step: 1 });
      running.resolve();
      return release.promise;
    },
  });
  const model = new MockModel([call("progress"), { text: "done" }]);
  const agent = new Agent({ id: randomUUID(), model, tools: { progress } });
  const controller = await controlled(agent, [{
    id: "slow-progress",
    setup(plugin) {
      plugin.hook(toolEvents.progress, () => gate.promise);
    },
  }]);
  try {
    const stream = agent.stream("go");
    const done = collect(stream);
    await running.promise;
    await agent.abort(stream.id!);
    expect(await controller.backend.executions.get("streams", stream.id!)).toMatchObject({ status: "cancelled" });
    gate.resolve();
    await done;
  } finally {
    gate.resolve();
    release.resolve("late");
    await controller.dispose();
  }
});

it("abort that races a suspension resolves after the cancellation is committed", async () => {
  const model = new MockModel([call("ask"), { text: "done" }]);
  const agent = new Agent({ id: randomUUID(), model, tools: { ask } });
  const controller = await controlled(agent);
  try {
    const stream = agent.stream("go");
    for await (const event of stream) {
      // The stream is still unwinding to its suspended outcome when the consumer sees the event.
      if (event.type === events.suspended) await agent.abort(stream.id!);
    }
    expect(await controller.backend.executions.get("streams", stream.id!)).toMatchObject({ status: "cancelled" });
  } finally {
    await controller.dispose();
  }
});
