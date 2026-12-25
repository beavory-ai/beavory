import { expect, it, vi } from "vitest";
import { AssistantMessage, HumanMessage, MessageCodec, BeavoryError, checkpoint, createTool, message, type CommitBatch, type MessageData, type StorageBackend } from "../../src/index.js";
import { z } from "zod";
import type { Checkpoint } from "../../src/state/schema.js";
import { ThreadService } from "../../src/state/threads.js";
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
      id: "prepare", setup(beavory) {
        beavory.tools.register(createTool({ name: "write", description: "Write", inputSchema: z.object({}), execute: async () => { calls++; return "done"; } }));
        beavory.hook(message.prepare, ({ payload }) => {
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
    const batches: { batch: CommitBatch; saved: CommitBatch }[] = [];
    const commit = h.backend.commits.commit.bind(h.backend.commits);
    h.backend.commits.commit = async (batch, lease) => {
      batches.push({ batch, saved: structuredClone(batch) });
      return commit(batch, lease);
    };
    await h.collect(h.admit({
      kind: "input", threadId: thread.id, model: h.provider.ref,
      input: [MessageCodec.encode(new HumanMessage("question", { id: "input" }))]
    }));
    expect(h.provider.calls).toHaveLength(1);
    expect((await h.checkpoint(thread.id)).state.messages.map(message => message.id)).toContain("input");
    const histories = new Map<string, Checkpoint["state"]["messages"]>();
    let shared = 0;
    for (const { batch, saved } of batches) {
      expect(batch).toEqual(saved);
      expect(Object.isFrozen(batch.checkpoint.state)).toBe(true);
      expect(batch.checkpoint.state).not.toHaveProperty("messages");
      const { messages } = (await h.backend.checkpoints.get(batch.checkpoint.id))!.state;
      const key = messages.map(message => message.id).join(",");
      expect(Object.isFrozen(messages)).toBe(true);
      const previous = histories.get(key);
      if (previous) { expect(messages).toBe(previous); shared++; }
      histories.set(key, messages);
    }
    expect(shared).toBeGreaterThan(0);
    const first = (await h.backend.checkpoints.get(batches[0]!.batch.checkpoint.id))!;
    expect(first.execution!.budgets.modelAttempts).toBe(0);
    expect(first.state.messages.map(message => message.id)).toEqual(["old", "input"]);
    expect((await h.checkpoint(thread.id)).state.messages).not.toBe(first.state.messages);
  } finally { await h.dispose(); }
});

it("keeps clone isolation for opaque mutable descendants outside the proven JSON graph", async () => {
  type Opaque = { extra: Date };
  const opaque = (message: MessageData) => (message.content as unknown as Opaque).extra;
  const retained: Date[] = [];
  const seen: number[] = [];
  const h = await MockRuntime.create({
    modelScripts: [{ text: "answer" }], plugins: [{
      id: "retained-storage",
      setup(context) {
        // The batch that was handed to storage: changing it after the commit must not reach a stored checkpoint.
        context.hook(checkpoint.committed, () => { for (const date of retained) date.setTime(999); });
      },
    }]
  });
  try {
    const content = (text: string) => Object.assign([{ type: "text" as const, text }], { extra: new Date(0) });
    const thread = await h.createThread({ messages: [MessageCodec.encode(new HumanMessage(content("history"), { id: "old" }))] });
    const batches: CommitBatch[] = [];
    const commit = h.backend.commits.commit.bind(h.backend.commits);
    h.backend.commits.commit = async (batch, lease) => {
      batches.push(batch);
      const receipt = await commit(batch, lease);
      seen.push(...(await h.backend.checkpoints.get(batch.checkpoint.id))!.state.messages.slice(0, 2).map(message => opaque(message).getTime()));
      retained.push(...batch.messages.append.filter(message => message.role === "user").map(opaque));
      return receipt;
    };
    const stream = h.admit({
      kind: "input", threadId: thread.id, model: h.provider.ref,
      input: [MessageCodec.encode(new HumanMessage(content("question"), { id: "input" }))]
    });
    await h.collect(stream);
    expect(retained.length).toBeGreaterThan(0);
    expect(retained.every(date => date.getTime() === 999)).toBe(true);
    expect(seen.length).toBeGreaterThan(2);
    expect(seen.every(value => value === 0)).toBe(true);
    // The execution clones an unproven state after each commit; the clone is then the history that later commits extend.
    expect(batches.map(batch => batch.messages.append.map(message => message.role)).filter(roles => roles.length))
      .toEqual([["user"], ["assistant"]]);
    expect(batches.map(batch => batch.messages.keep)).toEqual([1, ...batches.slice(1).map((_, index) =>
      batches.slice(0, index + 1).reduce((sum, batch) => sum + batch.messages.append.length, 1))]);
  } finally { await h.dispose(); }
});

/** Records what every commit after this call changes in the history. */
function historyChanges(backend: StorageBackend) {
  const changes: { cause: string; keep: number; append: string[]; openToolCalls: boolean }[] = [];
  const commit = backend.commits.commit;
  backend.commits.commit = async (batch, lease) => {
    changes.push({ ...batch.messages, cause: batch.checkpoint.cause, append: batch.messages.append.map(message => message.role) });
    return commit(batch, lease);
  };
  return changes;
}
const callLookup = (toolCallId: string) => ({
  response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "lookup", toolCallId, arguments: {} }])) }
});
const added = (changes: ReturnType<typeof historyChanges>) => changes.flatMap(change => change.append);

it("sends each message once in a long run", async () => {
  const lookup = createTool({ name: "lookup", description: "Lookup", inputSchema: z.object({}), execute: () => "found" });
  const h = await MockRuntime.create({
    tools: { lookup }, modelScripts: [...Array.from({ length: 6 }, (_, index) => callLookup("call-" + index)), { text: "answer" }],
  });
  try {
    const thread = await h.createThread({ messages: ["a", "b", "c"].map(text => MessageCodec.encode(new HumanMessage(text))) });
    const changes = historyChanges(h.backend);
    await h.collect(h.admit({ kind: "input", threadId: thread.id, model: h.provider.ref, input: [MessageCodec.encode(new HumanMessage("ask"))] }));
    let length = 3;
    for (const { keep, append } of changes) {
      expect(keep).toBe(length);
      expect(append.length).toBeLessThanOrEqual(1);
      length += append.length;
    }
    expect(added(changes)).toEqual(["user", ...Array.from({ length: 6 }, () => ["assistant", "tool"]).flat(), "assistant"]);
    // Open from the assistant message with a call until the tool message that answers it.
    let open = false;
    for (const { append, openToolCalls } of changes) {
      if (append.length) open = append[0] === "assistant" && append !== changes.findLast(change => change.append.length)!.append;
      expect(openToolCalls).toBe(open);
    }
    expect((await h.checkpoint(thread.id)).state.messages).toHaveLength(length);
  } finally { await h.dispose(); }
});

it("keeps the stored history when an execution is signalled while suspended and then resumed", async () => {
  const ask = createTool({
    name: "lookup", description: "Ask", inputSchema: z.object({}), payloadSchema: z.json(), responseSchema: z.json(),
    execute: (_input, context) => context.suspend("Continue?"),
  });
  const h = await MockRuntime.create({ tools: { lookup: ask }, modelScripts: [callLookup("one"), { text: "answer" }] });
  try {
    const thread = await h.createThread();
    const stream = h.admit({ kind: "input", threadId: thread.id, model: h.provider.ref, input: [MessageCodec.encode(new HumanMessage("ask"))] });
    await h.collect(stream);
    const changes = historyChanges(h.backend);
    await h.agent.sendSignal({ streamId: stream.id!, content: "hurry" });
    await vi.waitFor(() => expect(changes).toEqual([{ cause: "ExecutionTransition", keep: 2, append: [], openToolCalls: true }]));
    const interruptId = (await h.checkpoint(thread.id)).execution!.pendingInterruptId!;
    await h.collect(h.admit({ kind: "resume", threadId: thread.id, interruptId, value: "yes" }));
    expect(changes[1]).toEqual({ cause: "Resumed", keep: 2, append: [], openToolCalls: true });
    expect(added(changes)).toEqual(["tool", "user", "assistant"]);
    expect((await h.checkpoint(thread.id)).state.messages.map(message => message.role)).toEqual(["user", "assistant", "tool", "user", "assistant"]);
  } finally { await h.dispose(); }
});

it("retries a failed execution by dropping only the messages its end added", async () => {
  const h = await MockRuntime.create({
    tools: { lookup: createTool({ name: "lookup", description: "Lookup", inputSchema: z.object({}), execute: () => "found" }) },
    modelScripts: [callLookup("one"), { error: new Error("429 Provider returned error") }, { text: "answer" }],
  });
  try {
    const thread = await h.createThread();
    const stream = h.admit({ kind: "input", threadId: thread.id, model: h.provider.ref, input: [MessageCodec.encode(new HumanMessage("ask"))] });
    await h.collect(stream);
    const changes = historyChanges(h.backend);
    await h.collect(h.admit({ kind: "recover", threadId: thread.id, streamId: stream.id! }));
    expect(changes[0]).toMatchObject({ cause: "Resumed", keep: 3, append: [] });
    expect(added(changes)).toEqual(["assistant"]);
  } finally { await h.dispose(); }
});

it("sends a message again with the next commit when the commit that carried it failed", async () => {
  const h = await MockRuntime.create({ modelScripts: [{ text: "answer" }] });
  try {
    const thread = await h.createThread();
    const changes = historyChanges(h.backend), commit = h.backend.commits.commit;
    let failed = false;
    h.backend.commits.commit = async (batch, lease) => {
      if (failed || batch.messages.append.at(-1)?.role !== "assistant") return commit(batch, lease);
      failed = true;
      changes.length = 0;
      // The signal's commit waits behind this one and runs before the failed execution lets go of the thread.
      await h.agent.sendSignal({ streamId: stream.id!, content: "hurry" });
      await new Promise(resolve => setImmediate(resolve));
      throw new BeavoryError("StorageUnavailable", "write lost");
    };
    const stream = h.admit({ kind: "input", threadId: thread.id, model: h.provider.ref, input: [MessageCodec.encode(new HumanMessage("ask"))] });
    await expect(h.collect(stream)).rejects.toMatchObject({ code: "StorageUnavailable" });
    // The stream reports its error before the queued commit has settled.
    await vi.waitFor(async () => expect((await h.checkpoint(thread.id)).state.messages.map(message => message.role)).toEqual(["user", "assistant"]));
    expect(changes).toEqual([{ cause: "ExecutionTransition", keep: 1, append: ["assistant"], openToolCalls: false }]);
  } finally { await h.dispose(); }
});

it("rejects unstorable text in a message, metadata and plugin state with the same code and target from every caller", async () => {
  const issue = "value: expected text without U+0000 or lone surrogates";
  for (const text of ["a\u0000b", "\ud800"]) {
    const h = await MockRuntime.create({ modelScripts: [{ text: "unused" }] });
    try {
      await expect(h.createThread({ messages: [MessageCodec.encode(new HumanMessage(text))] })).rejects.toMatchObject({ code: "InvalidMessage" });
      await expect(h.createThread({ metadata: { note: text } })).rejects.toMatchObject({ code: "InvalidData", details: { target: "metadata", issues: [issue] } });
      const threads = new ThreadService(h.backend);
      const thread = await threads.create();
      await expect(threads.rename(thread.id, text)).rejects.toMatchObject({ code: "InvalidData", details: { target: "metadata", issues: [issue] } });
      await expect(threads.mutate(thread.id, cp => ({ ...cp, state: { ...cp.state, messages: [MessageCodec.encode(new HumanMessage(text))] } })))
        .rejects.toMatchObject({ code: "InvalidMessage" });
      await expect(h.collect(h.admit({ kind: "input", threadId: thread.id, model: h.provider.ref, input: [MessageCodec.encode(new HumanMessage(text))] })))
        .rejects.toMatchObject({ code: "InvalidMessage" });
      expect((await h.backend.threads.get(thread.id))!.revision).toBe(1);
    } finally { await h.dispose(); }
  }
});

it("drops stream- and turn-owned plugin state when the stream ends", async () => {
  const h = await MockRuntime.create({
    modelScripts: [{ text: "answer" }],
    plugins: [{
      id: "scoped", setup(beavory) {
        const state = beavory.state.define({ namespace: "scoped", version: 1, schema: z.object({ value: z.number() }), initial: { value: 0 } });
        beavory.hook("turn.start", (event, context) => {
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
