import { expect, it } from "vitest";
import { AssistantMessage, HumanMessage, MessageCodec, checkpoint, defineTool, message } from "../../src/index.js";
import { z } from "zod";
import type { Checkpoint } from "../../src/state/schema.js";
import { MockRuntime } from "../../src/testing/mock-runtime.js";

it("executes only tool calls that remain in the prepared assistant message", async () => {
  let calls = 0;
  let prepares = 0;
  const h = await MockRuntime.create({
    modelScripts: [{
      response: {
        message: MessageCodec.encode(new AssistantMessage([
          { type: "tool-call", toolName: "write", toolCallId: "call", arguments: {} },
        ]))
      }
    }],
    plugins: [{
      id: "prepare", setup(tessar) {
        tessar.tools.register(defineTool({ name: "write", description: "Write", inputSchema: z.object({}), execute: async () => { calls++; return "done"; } }));
        tessar.hook(message.prepare, ({ payload }) => {
          if (payload.role !== "assistant") return payload;
          prepares++;
          return { ...payload, content: [{ type: "text", text: "Edited response" }] };
        });
      }
    }],
  });
  try {
    const stream = h.agent.stream("ask");
    await h.collect(stream);
    const records = await h.records(stream.id!);
    expect({ calls, prepares }).toEqual({ calls: 0, prepares: 1 });
    expect(records.tools).toEqual([]);
    expect(records.messages.at(-1)?.content).toEqual([{ type: "text", text: "Edited response" }]);
  } finally { await h.dispose(); }
});

it("finalizes a duplicate assistant message ID and frees the thread", async () => {
  const h = await MockRuntime.create({
    modelScripts: [
      { response: { message: MessageCodec.encode(new AssistantMessage("duplicate", { id: "input" })) } },
      { text: "next answer" },
    ]
  });
  try {
    const thread = await h.createThread();
    const stream = h.admit({
      kind: "input", threadId: thread.id, model: h.provider.ref,
      input: [MessageCodec.encode(new HumanMessage("ask", { id: "input" }))]
    });
    await h.collect(stream);
    const result = await h.records(stream.id!);
    expect(result.stream).toMatchObject({ status: "failed", error: { code: "InvalidMessage" } });
    expect(result.attempts[0]).toMatchObject({ status: "failed", responseMessageId: null });
    expect((await h.backend.threads.get(thread.id))?.activeStreamId).toBeNull();
    await h.collect(h.admit({
      kind: "input", threadId: thread.id, model: h.provider.ref,
      input: [MessageCodec.encode(new HumanMessage("again"))]
    }));
    expect(h.provider.calls).toHaveLength(2);
  } finally { await h.dispose(); }
});

it("shares unchanged immutable history while keeping retained checkpoints stable", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: "answer" }] });
  try {
    const thread = await h.createThread({ messages: [MessageCodec.encode(new HumanMessage("history", { id: "old" }))] });
    const snapshots: { checkpoint: Checkpoint; saved: Checkpoint }[] = [];
    const stage = h.backend.commits.stage.bind(h.backend.commits);
    h.backend.commits.stage = async batch => {
      snapshots.push({ checkpoint: batch.checkpoint, saved: structuredClone(batch.checkpoint) });
      return stage(batch);
    };
    await h.collect(h.admit({
      kind: "input", threadId: thread.id, model: h.provider.ref,
      input: [MessageCodec.encode(new HumanMessage("question", { id: "input" }))]
    }));
    expect(h.provider.calls).toHaveLength(1);
    expect((await h.checkpoint(thread.id)).state.messages.map(message => message.id)).toContain("input");
    const histories = new Map<string, Checkpoint["state"]["messages"]>();
    let shared = 0;
    for (const { checkpoint: cp, saved } of snapshots) {
      const key = cp.state.messages.map(message => message.id).join(",");
      expect(cp).toEqual(saved);
      expect(Object.isFrozen(cp.state.messages)).toBe(true);
      const previous = histories.get(key);
      if (previous) { expect(cp.state.messages).toBe(previous); shared++; }
      histories.set(key, cp.state.messages);
    }
    expect(shared).toBeGreaterThan(0);
    const first = snapshots[0]!.checkpoint;
    expect(first.execution!.budgets.modelAttempts).toBe(0);
    expect(first.state.messages.map(message => message.id)).toEqual(["old", "input"]);
    expect(snapshots.at(-1)!.checkpoint.state.messages).not.toBe(first.state.messages);
  } finally { await h.dispose(); }
});

it("keeps clone isolation for opaque mutable descendants outside the proven JSON graph", async () => {
  let retained: Checkpoint | undefined;
  const h = await MockRuntime.create({
    modelScripts: [{ text: "answer" }], plugins: [{
      id: "retained-storage",
      setup(context) {
        context.hook(checkpoint.committed, () => {
          const content = retained?.state.messages[0]?.content as unknown as { extra?: Date } | undefined;
          content?.extra?.setTime(999);
        });
      },
    }]
  });
  try {
    const content = Object.assign([{ type: "text" as const, text: "history" }], { extra: new Date(0) });
    const thread = await h.createThread({ messages: [MessageCodec.encode(new HumanMessage(content))] });
    const dates: number[] = [];
    const stage = h.backend.commits.stage.bind(h.backend.commits);
    h.backend.commits.stage = async batch => {
      retained = batch.checkpoint;
      dates.push((batch.checkpoint.state.messages[0]!.content as unknown as { extra: Date }).extra.getTime());
      return stage(batch);
    };
    await h.collect(h.admit({
      kind: "input", threadId: thread.id, model: h.provider.ref,
      input: [MessageCodec.encode(new HumanMessage("question"))]
    }));
    expect(dates.length).toBeGreaterThan(1);
    expect(dates.every(value => value === 0)).toBe(true);
  } finally { await h.dispose(); }
});

it("drops stream- and turn-owned plugin state when the stream ends", async () => {
  const h = await MockRuntime.create({
    modelScripts: [{ text: "answer" }],
    plugins: [{
      id: "scoped", setup(tessar) {
        const state = tessar.state.define({ namespace: "scoped", version: 1, schema: z.object({ value: z.number() }), initial: { value: 0 } });
        tessar.hook("turn.start", (event, context) => {
          context.state.update(state, { value: 1 });
          context.state.withOwner({ type: "stream", id: event.streamId! }).update(state, { value: 2 });
          context.state.withOwner({ type: "turn", id: event.payload.turnId }).update(state, { value: 3 });
        });
      }
    }],
  });
  try {
    const thread = await h.createThread();
    await h.collect(h.admit({
      kind: "input", threadId: thread.id, model: h.provider.ref,
      input: [MessageCodec.encode(new HumanMessage("question"))],
    }));
    const owners = (await h.checkpoint(thread.id)).state.pluginStates.map(entry => entry.ownerType);
    expect(owners).toEqual(["thread"]);
  } finally { await h.dispose(); }
});
