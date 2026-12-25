import { model as modelHooks, stream as streamHooks } from "../../src/events/type.js";
import { z } from "zod";
import { expect, it, vi } from "vitest";
import { MockRuntime } from "../../src/testing/mock-runtime.js";
import { TessarError } from "../../src/errors.js";
import { AssistantMessage, HumanMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { defineTool, type ToolExecutionContext } from "../../src/tools/tool.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import { LEASE_RENEW_INTERVAL_MS } from "../../src/engine/frame.js";
import { LEASE_TTL_MS } from "../../src/state/threads.js";
import { Agent, Controller, buildInstruction, defineInterruption, ToolDecision } from "../../src/index.js";
import { defineEffect } from "../../src/engine/tracked-effects.js";
import { MockModel } from "../../src/testing/mock-model.js";

it.each([false, true])("honors stream.before after recovery with saved decision %s", async (saved) => {
  const backend = createMemoryBackend();
  const commit = backend.commits.commit;
  let failNext = true;
  backend.commits.commit = async (batch, lease) => {
    const cursor = batch.checkpoint.execution?.handlerCursor;
    const atDecision = cursor?.eventId === streamHooks.before && cursor.nextIndex > 0;
    if (failNext && (saved ? batch.checkpoint.cause === "Terminal" : atDecision)) {
      failNext = false;
      throw new TessarError("StorageUnavailable", "interrupted stream admission");
    }
    return commit(batch, lease);
  };
  let decisions = 0;
  const h = await MockRuntime.create({
    backend, modelScripts: [{ text: "unexpected" }], plugins: [{
      id: "stop-first",
      setup(tessar) {
        tessar.hook(streamHooks.before, (event) => {
          expect(event.payload.input.map((message) => message.id)).toEqual(["initial"]);
          decisions++;
          return { decision: "stop", reason: "initial policy" };
        });
      },
    }]
  });
  try {
    const thread = await h.createThread();
    const stream = h.admit({
      kind: "input", threadId: thread.id, model: h.provider.ref,
      input: [MessageCodec.encode(new HumanMessage("ask", { id: "initial" }))],
    });
    await expect(h.collect(stream)).rejects.toMatchObject({ code: "StorageUnavailable" });
    await h.collect(h.admit({ kind: "recover", threadId: thread.id, streamId: stream.id! }));
    expect(h.provider.calls).toHaveLength(0);
    expect(decisions).toBe(saved ? 1 : 2);
    expect((await h.records(stream.id!)).stream).toMatchObject({ status: "stopped", reason: "initial policy" });
  } finally {
    await h.dispose();
  }
});

it.each([true, false])("recovers with a new context without asking a hook again whose decision is stored (%s)", async (stored) => {
  const backend = createMemoryBackend(), commit = backend.commits.commit;
  let lost = false, recovering = false;
  backend.commits.commit = async (batch, lease) => {
    // The tool is about to start: what tool.before returned was stored by the commit before, if it returned anything.
    if (batch.records.some((record) => record.kind === "tool_executions" && record.data.status === "running") && !recovering) lost = true;
    if (lost) throw new TessarError("StorageUnavailable", "lost");
    return commit(batch, lease);
  };
  const asked: unknown[] = [], started: unknown[] = [], ran: string[] = [];
  const h = await MockRuntime.create({
    backend, modelScripts: [{ toolCalls: [{ name: "work", input: {} }] }, { text: "done" }],
    tools: { work: defineTool({ name: "work", description: "Work", inputSchema: z.object({}), execute: () => { ran.push("work"); return "ok"; } }) },
    plugins: [{
      id: "policy",
      setup(tessar) {
        tessar.hook("tool.before", (_event, context) => {
          asked.push(context.context);
          if (stored) return context.context?.role === "admin" ? ToolDecision.allow() : ToolDecision.deny("not an admin");
        });
        tessar.hook("tool.start", (_event, context) => { started.push(context.context); });
      },
    }],
  });
  try {
    const thread = await h.createThread();
    const stream = h.admit({
      kind: "input", threadId: thread.id, model: h.provider.ref, context: { role: "admin" }, input: [MessageCodec.encode(new HumanMessage("ask"))],
    });
    await h.collect(stream).catch(() => { });
    expect([asked, ran]).toEqual([[{ role: "admin" }], []]);
    lost = false;
    recovering = true;
    await h.collect(h.admit({ kind: "recover", threadId: thread.id, streamId: stream.id!, context: { role: "guest" } }));
    expect((await h.records(stream.id!)).stream.status).toBe("completed");
    // The approval given under the old context stays; a hook that decided nothing is asked with the new one.
    expect(asked).toEqual(stored ? [{ role: "admin" }] : [{ role: "admin" }, { role: "guest" }]);
    expect(ran).toEqual(["work"]);
    expect(started.at(-1)).toEqual({ role: "guest" });
  } finally { await h.dispose(); }
});

it.each(["plugin state", "an effect", "an auxiliary call", "a signal"])("prepares a tool call once when tool.before commits %s and the process is lost twice", async (commits) => {
  const backend = createMemoryBackend(), commit = backend.commits.commit;
  let lost = false, losses = 0, prepares = 0, commitsDone = 0;
  backend.commits.commit = async (batch, lease) => {
    if (lost) throw new TessarError("StorageUnavailable", "lost");
    const receipt = await commit(batch, lease);
    commitsDone++;
    return receipt;
  };
  const Audit = defineEffect({ id: "audit", version: 1, inputSchema: z.object({}), outputSchema: z.object({}), execute: async () => ({}) });
  const ran: number[] = [];
  const model = { providerId: "mock", modelId: "test" };
  const auxiliary = commits === "an auxiliary call" ? [{ text: "aux" }, { text: "aux" }, { text: "aux" }] : [];
  const h = await MockRuntime.create({
    backend,
    modelScripts: [{ toolCalls: [{ name: "work", input: { prepared: 0 } }] }, ...auxiliary, { text: "done" }],
    tools: {
      work: defineTool({
        name: "work", description: "Work", inputSchema: z.object({ prepared: z.number() }),
        execute: ({ prepared }) => { ran.push(prepared); return "ok"; },
      }),
    },
    plugins: [{
      id: "policy",
      setup(tessar) {
        tessar.effects.register(Audit);
        const asked = tessar.state.define({ namespace: "asked", version: 1, schema: z.number(), initial: 0 });
        tessar.hook("tool.prepare", ({ payload }) => {
          prepares++;
          return { ...payload, arguments: { prepared: Number(payload.arguments.prepared) + 1 } };
        });
        tessar.hook("tool.before", async (_event, context) => {
          if (commits === "plugin state") {
            context.state.update(asked, (count) => count + 1);
            await context.state.commit();
          } else if (commits === "an effect") await context.effects.execute(Audit, {}, { key: "audit-" + losses });
          else if (commits === "a signal") {
            const before = commitsDone;
            await h.agent.sendSignal({ streamId: String(context.streamId), content: "hurry" });
            // It resolves once accepted; the write follows.
            await vi.waitFor(() => expect(commitsDone).toBeGreaterThan(before));
          }
          else for await (const _ of context.models.stream({ model, instructions: buildInstruction([]), messages: [], tools: [] })) { /* consume */ }
          lost = losses++ < 2;
        });
      },
    }],
  });
  try {
    const thread = await h.createThread();
    const stream = h.admit({
      kind: "input", threadId: thread.id, model: h.provider.ref, input: [MessageCodec.encode(new HumanMessage("ask"))],
    });
    await expect(h.collect(stream)).rejects.toMatchObject({ code: "StorageUnavailable" });
    const recover = () => h.collect(h.admit({ kind: "recover", threadId: thread.id, streamId: stream.id! }));
    lost = false;
    await expect(recover()).rejects.toMatchObject({ code: "StorageUnavailable" });
    lost = false;
    await recover();
    expect(losses).toBe(3);
    expect(prepares).toBe(1);
    expect(ran).toEqual([1]);
    const { stream: ended, tools, attempts } = await h.records(stream.id!);
    expect(ended.status).toBe("completed");
    // Every model call had finished, the auxiliary ones too.
    expect(new Set(attempts.map((attempt) => attempt.status))).toEqual(new Set(["succeeded"]));
    expect(tools[0]).toMatchObject({ arguments: { prepared: 1 }, status: "succeeded" });
  } finally { await h.dispose(); }
});

it.each(["a crash", "a failure"].flatMap((ended) => ["allows", "blocks", "selects"].map((policy) => ({ ended, policy }))))("asks model.select again for the model a recovery passes after $ended, when the policy $policy", async ({ ended, policy }) => {
  const backend = createMemoryBackend(), commit = backend.commits.commit;
  let lost = false, prepared = 0;
  backend.commits.commit = async (batch, lease) => {
    if (lost) throw new TessarError("StorageUnavailable", "lost");
    return commit(batch, lease);
  };
  const asked: string[] = [];
  const h = await MockRuntime.create({
    backend, modelScripts: [{ text: "done" }],
    plugins: [{
      id: "policy",
      setup(tessar) {
        const seen = tessar.state.define({ namespace: "seen", version: 1, schema: z.number(), initial: 0 });
        tessar.hook("model.select", ({ payload: { model } }) => {
          asked.push(model.modelId);
          if (policy === "blocks" && model.modelId === "second") throw new Error("not this model");
          return policy === "selects" ? { decision: "select", model: { ...model, modelId: model.modelId + "-chosen" } } : { decision: "allow" };
        });
        tessar.hook("context.prepare", async (_event, context) => {
          if (prepared++) return;
          // Saved after the decision, so the decision is in the checkpoint a recovery starts from.
          context.state.update(seen, () => 1);
          await context.state.commit();
          if (ended === "a failure") throw new Error("not now");
          lost = true;
        });
      },
    }],
  });
  try {
    const thread = await h.createThread(), first = { providerId: "mock", modelId: "first" };
    const stream = h.admit({ kind: "input", threadId: thread.id, model: first, input: [MessageCodec.encode(new HumanMessage("ask"))] });
    await h.collect(stream).catch((error) => { if (!lost) throw error; });
    lost = false;
    await h.collect(h.admit({ kind: "recover", threadId: thread.id, streamId: stream.id!, model: { providerId: "mock", modelId: "second" } }));
    expect(asked).toEqual(["first", "second"]);
    expect(h.provider.calls.map((call) => call.model.modelId)).toEqual(policy === "blocks" ? [] : [policy === "selects" ? "second-chosen" : "second"]);
    expect((await h.records(stream.id!)).stream.status).toBe(policy === "blocks" ? "failed" : "completed");
  } finally { await h.dispose(); }
});

it("keeps a stored turn.decision answer when a recovery passes another model", async () => {
  const backend = createMemoryBackend(), commit = backend.commits.commit;
  let asked = 0, lost = false;
  backend.commits.commit = async (batch, lease) => {
    if (lost) throw new TessarError("StorageUnavailable", "lost");
    const receipt = await commit(batch, lease);
    lost = batch.checkpoint.execution?.handlerCursor?.eventId === "turn.decision";
    return receipt;
  };
  const h = await MockRuntime.create({
    backend, modelScripts: [{ text: "done" }],
    plugins: [{ id: "policy", setup(tessar) { tessar.hook("turn.decision", () => { asked++; return { decision: "stop", reason: "enough" }; }); } }],
  });
  try {
    const thread = await h.createThread();
    const stream = h.admit({ kind: "input", threadId: thread.id, model: h.provider.ref, input: [MessageCodec.encode(new HumanMessage("ask"))] });
    await expect(h.collect(stream)).rejects.toMatchObject({ code: "StorageUnavailable" });
    backend.commits.commit = commit;
    await h.collect(h.admit({ kind: "recover", threadId: thread.id, streamId: stream.id!, model: { providerId: "mock", modelId: "second" } }));
    expect(asked).toBe(1);
    expect((await h.records(stream.id!)).stream).toMatchObject({ status: "stopped", reason: "enough" });
  } finally { await h.dispose(); }
});

it.each(["a crash", "a failure"])("ends failed when a tool.result hook throws while a recovery after %s publishes a stored result", async (ended) => {
  const backend = createMemoryBackend(), commit = backend.commits.commit;
  let lost = false, runs = 0, asked = 0;
  backend.commits.commit = async (batch, lease) => {
    if (lost) throw new TessarError("StorageUnavailable", "lost");
    return commit(batch, lease);
  };
  const h = await MockRuntime.create({
    backend, modelScripts: [{ toolCalls: [{ name: "work", input: {} }] }, { text: "done" }],
    tools: { work: defineTool({ name: "work", description: "Work", inputSchema: z.object({}), execute: () => { runs++; return "ok"; } }) },
    plugins: [{
      id: "results",
      setup(tessar) {
        tessar.hook("tool.result", () => {
          lost = asked++ === 0 && ended === "a crash";
          throw new Error("bad result");
        });
      },
    }],
  });
  try {
    const thread = await h.createThread();
    const input = { kind: "input" as const, threadId: thread.id, model: h.provider.ref, input: [MessageCodec.encode(new HumanMessage("ask"))] };
    const stream = h.admit(input);
    await h.collect(stream).catch((error) => { if (!lost) throw error; });
    lost = false;
    const events = await h.collect(h.admit({ kind: "recover", threadId: thread.id, streamId: stream.id! }));
    expect(events.find((event) => event.type === streamHooks.end)?.payload).toMatchObject({ status: "failed", error: { message: "bad result" } });
    expect((await h.records(stream.id!)).stream).toMatchObject({ status: "failed", endedAt: expect.any(String) });
    expect([runs, asked]).toEqual([1, 2]);
    // The Thread is free for new input.
    await h.collect(h.admit({ ...input, input: [MessageCodec.encode(new HumanMessage("again"))] }));
    expect(h.provider.calls).toHaveLength(2);
  } finally { await h.dispose(); }
});

it("counts a turn once in Session state when turn.decision runs again after a crash", async () => {
  const backend = createMemoryBackend(), commit = backend.commits.commit;
  let lost = false, asked = 0;
  backend.commits.commit = async (batch, lease) => {
    if (lost) throw new TessarError("StorageUnavailable", "lost");
    return commit(batch, lease);
  };
  const counts: unknown[] = [];
  const h = await MockRuntime.create({
    backend, modelScripts: [{ text: "done" }],
    plugins: [{
      id: "session-turns",
      setup(tessar) {
        const turns = tessar.state.define({
          namespace: "session-turns", version: 1,
          schema: z.object({ turns: z.number(), lastTurnId: z.string().nullable() }), initial: { turns: 0, lastTurnId: null },
        });
        tessar.hook("turn.decision", async ({ payload: { turnId } }, context) => {
          const usage = context.state.owned({ type: "session", id: "s" });
          const current = await usage.read(turns);
          if (current.value.lastTurnId !== turnId)
            await usage.update(turns, current.revision, { turns: current.value.turns + 1, lastTurnId: turnId });
          counts.push((await usage.read(turns)).value.turns);
          lost = asked++ === 0;
        });
      },
    }],
  });
  try {
    const thread = await h.createThread();
    const stream = h.admit({
      kind: "input", threadId: thread.id, model: h.provider.ref, input: [MessageCodec.encode(new HumanMessage("ask"))],
    });
    await expect(h.collect(stream)).rejects.toMatchObject({ code: "StorageUnavailable" });
    lost = false;
    await h.collect(h.admit({ kind: "recover", threadId: thread.id, streamId: stream.id! }));
    expect(counts).toEqual([1, 1]);
  } finally { await h.dispose(); }
});

it.each(["a hook", "a tool"])("ends an auxiliary model call that was running in %s when the process was lost", async (caller) => {
  const backend = createMemoryBackend(), commit = backend.commits.commit;
  let lost = false, calls = 0;
  backend.commits.commit = async (batch, lease) => {
    if (lost) throw new TessarError("StorageUnavailable", "lost");
    const receipt = await commit(batch, lease);
    lost = batch.records.some((record) => record.kind === "model_attempts" && record.data.purpose === "auxiliary" && record.data.status === "running") && calls++ === 0;
    return receipt;
  };
  const model = { providerId: "mock", modelId: "test" };
  const ask = async (context: Pick<ToolExecutionContext, "models">) => {
    for await (const _ of context.models.stream({ model, instructions: buildInstruction([]), messages: [], tools: [] })) { /* consume */ }
  };
  const h = await MockRuntime.create({
    backend,
    modelScripts: [{ toolCalls: [{ name: "work", input: {} }] }, { text: "aux" }, { text: "aux" }, { text: "done" }],
    tools: {
      work: defineTool({
        name: "work", description: "Work", inputSchema: z.object({}),
        execute: async (_input, context) => { if (caller === "a tool") await ask(context); return "ok"; },
      }),
    },
    plugins: [{ id: "policy", setup(tessar) { tessar.hook("tool.before", async (_event, context) => { if (caller === "a hook") await ask(context); }); } }],
  });
  try {
    const thread = await h.createThread();
    const stream = h.admit({
      kind: "input", threadId: thread.id, model: h.provider.ref, input: [MessageCodec.encode(new HumanMessage("ask"))],
    });
    await expect(h.collect(stream)).rejects.toMatchObject({ code: "StorageUnavailable" });
    lost = false;
    const auxiliary = async () => (await h.records(stream.id!)).attempts.filter((attempt) => attempt.purpose === "auxiliary");
    expect(await auxiliary()).toMatchObject([{ status: "running", endedAt: null }]);
    await h.collect(h.admit({ kind: "recover", threadId: thread.id, streamId: stream.id! }));
    const interrupted = { status: "interrupted", endedAt: expect.any(String), error: { code: "InterruptedModelCall" } };
    const attempts = await auxiliary();
    expect(attempts).toHaveLength(caller === "a hook" ? 2 : 1);
    expect(attempts).toContainEqual(expect.objectContaining({ ...interrupted, error: expect.objectContaining(interrupted.error) }));
    expect(attempts.filter((attempt) => attempt.status === "running")).toEqual([]);
    expect((await h.records(stream.id!)).stream.status).toBe(caller === "a hook" ? "completed" : "cancelled");
  } finally { await h.dispose(); }
});

it.each(["every later write", "only the next write"])("reuses a committed model response instead of issuing it again after %s fails", async (failing) => {
  let tools = 0,
    failNext = false;
  const backend = createMemoryBackend(),
    commit = backend.commits.commit;
  backend.commits.commit = async (batch, lease) => {
    if (failNext) {
      failNext = failing === "every later write";
      throw new TessarError("StorageUnavailable", "simulated crash");
    }
    const receipt = await commit(batch, lease);
    if (
      batch.checkpoint.cause === "MessageCommitted" &&
      batch.messages.append.at(-1)?.role === "assistant" &&
      batch.checkpoint.execution?.phase === "BeforeTool"
    )
      failNext = true;
    return receipt;
  };
  const harness = await MockRuntime.create({
    backend,
    plugins: [
      {
        id: "tools",
        setup(tessar) {
          tessar.tools.register(
            defineTool({
              name: "write",
              description: "write",
              inputSchema: z.object({}),
              execute: async () => {
                tools++;
                return "done";
              },
            }),
          );
        },
      },
    ],
    modelScripts: [
      {
        response: {
          message: MessageCodec.encode(
            new AssistantMessage([
              {
                type: "tool-call",
                toolCallId: "c",
                toolName: "write",
                arguments: {},
              },
            ]),
          ),
        },
      },
      { text: "final" },
    ],
  });
  try {
    const thread = await harness.createThread(),
      stream = harness.admit({
        kind: "input",
        threadId: thread.id,
        input: [MessageCodec.encode(new HumanMessage("ask"))],
        model: { providerId: "mock", modelId: "test" },
      });
    if (failing === "every later write")
      await expect(harness.collect(stream)).rejects.toMatchObject({ code: "StorageUnavailable" });
    else
      expect((await harness.collect(stream)).find((event) => event.type === streamHooks.end)?.payload)
        .toMatchObject({ status: "interrupted", error: { code: "StorageUnavailable" } });
    expect(tools).toBe(0);
    expect(harness.provider.calls).toHaveLength(1);
    failNext = false;
    await harness.collect(
      harness.admit({
        kind: "recover",
        threadId: thread.id,
        streamId: stream.id!,
      }),
    );
    expect(tools).toBe(1);
    expect(harness.provider.calls).toHaveLength(2);
    expect((await harness.records(stream.id!)).stream.status).toBe("completed");
  } finally {
    await harness.dispose();
  }
});
it.each([0, 1])("recovers interrupted model attempt %i by index even when loaded newest first", async (interruptedIndex) => {
  const backend = createMemoryBackend(),
    commit = backend.commits.commit;
  const page = backend.executions.page;
  backend.executions.page = async (...args) => {
    const result = await page(...args);
    if (args[0] !== "model_attempts") return result;
    const indexOf = (row: (typeof result.items)[number]) => "attemptIndex" in row ? row.attemptIndex : 0;
    return { ...result, items: result.items.toSorted((a, b) => indexOf(b) - indexOf(a)) };
  };
  let failCleanup = false,
    armed = false;
  backend.commits.commit = async (batch, lease) => {
    if (failCleanup) {
      failCleanup = false;
      throw new TessarError(
        "StorageUnavailable",
        "crash before error checkpoint",
      );
    }
    const receipt = await commit(batch, lease);
    if (
      !armed &&
      batch.checkpoint.execution?.phase === "ModelPending" &&
      batch.records.some(
        (r) => r.kind === "model_attempts" && r.data.status === "running" &&
          r.data.attemptIndex === interruptedIndex,
      )
    ) {
      failCleanup = true;
      armed = true;
    }
    return receipt;
  };
  const harness = await MockRuntime.create({
    backend,
    plugins: [
      {
        id: "retry",
        setup(tessar) {
          tessar.hook(modelHooks.recover, () => ({
            decision: "retry" as const,
          }));
        },
      },
    ],
    modelScripts: [
      { error: new TessarError("ProviderError", "failed") },
      ...(interruptedIndex ? [{ error: new TessarError("ProviderError", "interrupted") }] : []),
      { text: "done" },
    ],
  });
  try {
    const thread = await harness.createThread(),
      stream = harness.admit({
        kind: "input",
        threadId: thread.id,
        input: [MessageCodec.encode(new HumanMessage("ask"))],
        model: { providerId: "mock", modelId: "test" },
      });
    await expect(harness.collect(stream)).rejects.toThrow();
    await harness.collect(
      harness.admit({
        kind: "recover",
        threadId: thread.id,
        streamId: stream.id!,
      }),
    );
    const records = await harness.records(stream.id!);
    const attempts = [...records.attempts].sort((a, b) => a.attemptIndex - b.attemptIndex);
    expect(attempts.map((a) => a.status)).toEqual([
      ...(interruptedIndex ? ["failed"] : []),
      "interrupted",
      "succeeded",
    ]);
    expect(attempts.at(-1)!.callId).toBe(attempts[0]!.callId);
    expect(attempts.at(-1)!.attemptIndex).toBe(interruptedIndex + 1);
  } finally {
    await harness.dispose();
  }
});
it.each(["completed", "safeToRetry", "slow"] as const)("recovers a %s tool at the call limit", async (outcome) => {
  let effects = 0;
  let time = Date.now();
  const backend = createMemoryBackend({ clock: { now: () => new Date(time).toISOString() } });
  if (outcome === "slow") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const harness = await MockRuntime.create({
    backend,
    limits: { maxToolCalls: 1 },
    plugins: [
      {
        id: "tools",
        setup(tessar) {
          tessar.tools.register(
            defineTool({
              name: "write",
              description: "write",
              inputSchema: z.object({}),
              execute: async () => {
                effects++;
                if (effects === 1) throw new TessarError("StorageUnavailable", "ack lost");
                return "retried";
              },
              recovery: {
                idempotencyKey: (_input, identity) => identity.id,
                reconcile: async () => {
                  if (outcome === "safeToRetry") return { status: outcome };
                  if (outcome === "slow") {
                    for (let elapsed = 0; elapsed <= LEASE_TTL_MS; elapsed += LEASE_RENEW_INTERVAL_MS) {
                      time += LEASE_RENEW_INTERVAL_MS;
                      await vi.advanceTimersByTimeAsync(LEASE_RENEW_INTERVAL_MS);
                    }
                  }
                  return { status: "completed", output: "done" };
                },
              },
            }),
          );
        },
      },
    ],
    modelScripts: [
      {
        response: {
          message: MessageCodec.encode(
            new AssistantMessage([
              {
                type: "tool-call",
                toolCallId: "c",
                toolName: "write",
                arguments: {},
              },
            ]),
          ),
        },
      },
      { text: "done" },
    ],
  });
  try {
    const thread = await harness.createThread(),
      stream = harness.admit({
        kind: "input",
        threadId: thread.id,
        input: [MessageCodec.encode(new HumanMessage("ask"))],
        model: { providerId: "mock", modelId: "test" },
      });
    expect((await harness.collect(stream)).find((event) => event.type === streamHooks.end)?.payload).toMatchObject({
      status: "interrupted", endedAt: null, error: { code: "StorageUnavailable" },
    });
    await harness.collect(
      harness.admit({
        kind: "recover",
        threadId: thread.id,
        streamId: stream.id!,
      }),
    );
    expect(effects).toBe(outcome === "safeToRetry" ? 2 : 1);
    const result = await harness.records(stream.id!);
    expect(result.tools[0]!.status).toBe(
      "succeeded",
    );
    expect(result.tools[0]!.idempotencyKey).toBe(result.tools[0]!.id);
    if (outcome !== "safeToRetry") expect(JSON.stringify(result.tools[0]!.result)).toContain("done");
    expect(result.stream.status).toBe("completed");
  } finally {
    await harness.dispose();
    vi.useRealTimers();
  }
});
it("closes recovery with an unknown tool result and accepts another message in the same thread", async () => {
  let effects = 0;
  let reconciled = 0;
  const cancellation = Promise.withResolvers<void>();
  const harness = await MockRuntime.create({
    plugins: [
      {
        id: "tools",
        setup(tessar) {
          tessar.tools.register(
            defineTool({
              name: "write",
              description: "write",
              inputSchema: z.object({}),
              recovery: {
                idempotencyKey: (_, { id }) => id,
                reconcile: async () => {
                  reconciled++;
                  return { status: "unknown" };
                },
              },
              execute: async () => {
                effects++;
                throw new TessarError(
                  "StorageUnavailable",
                  "lost external acknowledgement",
                );
              },
            }),
          );
          tessar.hook(streamHooks.cancel, () => cancellation.promise);
        },
      },
    ],
    modelScripts: [
      {
        response: {
          message: MessageCodec.encode(
            new AssistantMessage([
              {
                type: "tool-call",
                toolCallId: "c",
                toolName: "write",
                arguments: {},
              },
            ]),
          ),
        },
      },
      { text: "next answer" },
    ],
  });
  try {
    const thread = await harness.createThread(),
      stream = harness.admit({
        kind: "input",
        threadId: thread.id,
        input: [MessageCodec.encode(new HumanMessage("ask"))],
        model: { providerId: "mock", modelId: "test" },
      });
    expect((await harness.collect(stream)).find((event) => event.type === streamHooks.end)?.payload).toMatchObject({
      status: "interrupted", endedAt: null, error: { code: "StorageUnavailable" },
    });
    const session = await harness.controller.createSession();
    await session.thread.switch(thread.id);
    const recoveredReceipt = await session.recover({ streamId: stream.id! });
    expect(recoveredReceipt.streamId).toBe(stream.id);
    expect(reconciled).toBe(1);
    expect(harness.provider.calls).toHaveLength(1);
    await session.followUp("Read the previous outcome");
    cancellation.resolve();
    await expect.poll(() => harness.provider.calls.length).toBe(2);
    const recovered = await harness.records(stream.id!);
    expect(recovered.stream).toMatchObject({
      status: "cancelled",
      reason: "ToolOutcomeUnknown",
    });
    expect(recovered.tools[0]).toMatchObject({ status: "interrupted", result: { toolCallId: "c" } });
    expect(session.thread.getId()).toBe(thread.id);
    expect(harness.provider.calls[1]?.messages).toContainEqual(expect.objectContaining({
      role: "tool", toolCallId: "c",
      content: [{ type: "text", text: expect.stringContaining("effects may already have been applied") }],
    }));
    expect(effects).toBe(1);
  } finally {
    cancellation.resolve();
    await harness.dispose();
  }
});

/** A backend whose first execution crashes after committing a running model attempt, so its stream needs recover. */
function crashingModelCall() {
  const backend = createMemoryBackend(), commit = backend.commits.commit;
  let failCleanup = false, armed = false;
  backend.commits.commit = async (batch, lease) => {
    if (failCleanup) {
      failCleanup = false;
      throw new TessarError("StorageUnavailable", "crash before error checkpoint");
    }
    const receipt = await commit(batch, lease);
    if (!armed && batch.checkpoint.execution?.phase === "ModelPending" &&
      batch.records.some((r) => r.kind === "model_attempts" && r.data.status === "running")) {
      failCleanup = true;
      armed = true;
    }
    return receipt;
  };
  return backend;
}
const RetryApproval = defineInterruption({ id: "retry.approve", version: 1, responseSchema: z.object({ ok: z.boolean() }), resolve: () => ({ decision: "retry" as const }) });
const withinOneSecond = <T>(promise: Promise<T>) =>
  Promise.race([promise, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 1000))]);

it("a recover whose model.recover suspends ends suspended, without a stream.error", async () => {
  const backend = crashingModelCall();
  let recovering = false;
  const harness = await MockRuntime.create({
    backend,
    plugins: [{
      id: "ask-before-retry",
      setup(tessar) {
        tessar.interruptions.register(RetryApproval);
        tessar.hook(modelHooks.recover, (_event, context) => recovering ? context.suspend(RetryApproval) : { decision: "retry" as const });
      },
    }],
    modelScripts: [{ error: new TessarError("ProviderError", "failed") }, { text: "done" }],
  });
  try {
    const thread = await harness.createThread();
    const first = harness.admit({ kind: "input", threadId: thread.id, input: [MessageCodec.encode(new HumanMessage("ask"))], model: { providerId: "mock", modelId: "test" } });
    await expect(harness.collect(first)).rejects.toThrow();
    recovering = true;
    const events = await withinOneSecond(harness.collect(harness.admit({ kind: "recover", threadId: thread.id, streamId: first.id! })));
    expect(events === "hung" ? events : events.map((event) => event.type).filter((type) => type.startsWith("stream."))).toEqual([streamHooks.suspended]);
    expect((await harness.records(first.id!)).stream.status).toBe("suspended");
  } finally {
    await harness.dispose();
  }
});

it("a Session recover whose model.recover suspends resolves, and its state reads suspended like storage", async () => {
  const backend = crashingModelCall();
  let recovering = false;
  const provider = new MockModel([{ error: new TessarError("ProviderError", "failed") }, { text: "done" }]);
  const controller = new Controller({
    id: "session-recover-suspend",
    agent: new Agent({ id: "session-recover-suspend", model: { providerId: "mock", modelId: "test" } }),
    plugins: [
      { id: "storage", setup(tessar) { tessar.storage.register(backend); } },
      { id: "provider", setup(tessar) { tessar.models.register({ id: "mock", create: (id) => provider.withModel(id) }); } },
      {
        id: "ask-before-retry",
        setup(tessar) {
          tessar.interruptions.register(RetryApproval);
          tessar.hook(modelHooks.recover, (_event, context) => recovering ? context.suspend(RetryApproval) : { decision: "retry" as const });
        },
      },
    ],
  });
  await controller.initialize();
  try {
    const session = await controller.createSession();
    const thread = await session.thread.create();
    const reports: string[] = [];
    session.subscribe((event) => { if (event.type.startsWith("stream.")) reports.push(event.type); });
    const first = await session.followUp("ask");
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    reports.length = 0;
    recovering = true;
    const recovered = await withinOneSecond(session.recover({ streamId: first.streamId }));
    expect(recovered).toEqual({ streamId: first.streamId, threadId: thread.id });
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    expect(reports).toEqual([streamHooks.suspended]);
    const stored = await backend.executions.get("streams", first.streamId, { threadId: thread.id });
    expect(stored?.status).toBe("suspended");
    expect(session.state.get()).toMatchObject({ status: "suspended", error: null, interrupt: { definitionId: "retry.approve" } });
  } finally {
    await controller.dispose();
  }
});

it.each(["an Agent call", "a closed Session"] as const)(
  "agent.abort cancels a recover that model.recover suspended, on a Thread from %s, once the cancel is committed",
  async (origin) => {
    const backend = crashingModelCall();
    let recovering = false;
    const provider = new MockModel([{ error: new TessarError("ProviderError", "failed") }, { text: "unused" }]);
    const agent = new Agent({ id: "abort-recover-suspend", model: { providerId: "mock", modelId: "test" } });
    const controller = new Controller({
      id: "abort-recover-suspend",
      agent,
      plugins: [
        { id: "storage", setup(tessar) { tessar.storage.register(backend); } },
        { id: "provider", setup(tessar) { tessar.models.register({ id: "mock", create: (id) => provider.withModel(id) }); } },
        {
          id: "ask-before-retry",
          setup(tessar) {
            tessar.interruptions.register(RetryApproval);
            tessar.hook(modelHooks.recover, (_event, context) => recovering ? context.suspend(RetryApproval) : { decision: "retry" as const });
          },
        },
      ],
    });
    await controller.initialize();
    try {
      let threadId: string, streamId: string;
      if (origin === "an Agent call") {
        const first = agent.stream("ask");
        try { for await (const _event of first); } catch { /* the crash may end the stream with an error */ }
        [threadId, streamId] = [first.threadId, first.id!];
      } else {
        const session = await controller.createSession();
        threadId = (await session.thread.create()).id;
        streamId = (await session.followUp("ask")).streamId;
        await vi.waitFor(() => expect(session.isIdle()).toBe(true));
        await session.dispose();
      }
      recovering = true;
      expect(await agent.generate({ recover: { threadId, streamId } })).toMatchObject({ status: "suspended", streamId });
      const stored = async () => (await backend.executions.get("streams", streamId, { threadId }))?.status;
      expect(await stored()).toBe("suspended");
      await agent.abort(streamId, { reason: "stop" });
      expect(await stored()).toBe("cancelled");
    } finally {
      await controller.dispose();
    }
  },
);

it.each(["Agent", "Session"] as const)(
  "a signal sent as soon as model.recover suspended a recover is stored and reaches the resumed model (%s)",
  async (via) => {
    const backend = crashingModelCall();
    let recovering = false, streamId = "";
    let sent: Promise<string> | undefined;
    const provider = new MockModel([{ error: new TessarError("ProviderError", "failed") }, { text: "done" }]);
    // Untyped, like the fixture's: the test's interruption is not in InterruptionMap.
    const agent: Agent = new Agent({ id: "recover-suspend-signal", model: { providerId: "mock", modelId: "test" } });
    let session: Awaited<ReturnType<Controller["createSession"]>> | undefined;
    // Sends as soon as the suspended stream takes signals: on each microtask until one is accepted.
    const sendWhenOpen = async () => {
      for (let attempt = 0; attempt < 1000; attempt++) {
        await Promise.resolve();
        const accepted = await (via === "Agent"
          ? agent.sendSignal({ streamId, content: "late news" })
          : session!.sendSignal({ content: "late news" })).then(() => true, () => false);
        if (accepted) return "accepted";
      }
      return "refused";
    };
    const controller = new Controller({
      id: "recover-suspend-signal",
      agent,
      plugins: [
        { id: "storage", setup(tessar) { tessar.storage.register(backend); } },
        { id: "provider", setup(tessar) { tessar.models.register({ id: "mock", create: (id) => provider.withModel(id) }); } },
        {
          id: "ask-before-retry",
          setup(tessar) {
            tessar.interruptions.register(RetryApproval);
            tessar.hook(modelHooks.recover, (_event, context) => recovering ? context.suspend(RetryApproval) : { decision: "retry" as const });
            tessar.hook(streamHooks.suspended, () => { if (recovering) sent ??= sendWhenOpen(); });
          },
        },
      ],
    });
    await controller.initialize();
    try {
      let threadId: string;
      if (via === "Agent") {
        const first = agent.stream("ask");
        try { for await (const _event of first); } catch { /* the crash may end the stream with an error */ }
        [threadId, streamId] = [first.threadId, first.id!];
        recovering = true;
        expect(await agent.generate({ recover: { threadId, streamId } })).toMatchObject({ status: "suspended" });
      } else {
        session = await controller.createSession();
        threadId = (await session.thread.create()).id;
        streamId = (await session.followUp("ask")).streamId;
        await vi.waitFor(() => expect(session!.isIdle()).toBe(true));
        recovering = true;
        await session.recover({ streamId });
        await vi.waitFor(() => expect(session!.state.get().status).toBe("suspended"));
      }
      expect(await sent).toBe("accepted");
      const pending = async () => (await backend.checkpoints.get((await backend.threads.get(threadId))!.currentCheckpointId))
        ?.execution?.pendingSignals?.map((message) => message.content);
      await vi.waitFor(async () => expect(await pending()).toEqual([[{ type: "text", text: "late news" }]]));
      expect(controller.diagnostics.map((entry) => entry.code)).not.toContain("OwnershipLost");
      recovering = false;
      const interrupt = (await backend.executions.page("interrupts", threadId, { streamId, limit: 10 })).items.find((record) => record.status === "pending")!;
      if (via === "Agent") expect(await agent.generate({ resume: { interrupt: { id: interrupt.id, threadId }, value: { ok: true } } })).toMatchObject({ status: "completed" });
      else {
        await session!.resume({ interrupt: { id: interrupt.id }, value: { ok: true } });
        await vi.waitFor(() => expect(session!.state.get().status).toBe("completed"));
      }
      expect(JSON.stringify(provider.calls.at(-1)!.messages)).toContain("late news");
    } finally {
      await controller.dispose();
    }
  },
);

it.each((["model.error", "model.recover"] as const).flatMap((lostIn) => [true, false].map((policy) => ({ lostIn, policy }))))("gives model.recover the stored failure of a call that failed before the process was lost in $lostIn (retries it: $policy)", async ({ lostIn, policy }) => {
  const backend = createMemoryBackend(), { commit } = backend.commits, asked: unknown[] = [];
  let lost = false, recovering = false;
  backend.commits.commit = async (batch, lease) => {
    if (lost) throw new TessarError("StorageUnavailable", "process lost");
    return commit(batch, lease);
  };
  const lose = (name: string) => { if (!recovering && name === lostIn) lost = true; };
  const harness = await MockRuntime.create({
    backend,
    plugins: [{
      id: "policy",
      setup(tessar) {
        tessar.hook(modelHooks.error, () => lose("model.error"));
        tessar.hook(modelHooks.recover, ({ payload }) => {
          lose("model.recover");
          if (!recovering) return;
          asked.push(payload);
          if (payload.error.code === (policy ? "InvalidKey" : "InterruptedModelCall")) return { decision: "retry" as const };
        });
      },
    }],
    modelScripts: [{ error: new TessarError("InvalidKey", "invalid api key") }, { text: "done" }],
  });
  try {
    const thread = await harness.createThread();
    const first = harness.admit({ kind: "input", threadId: thread.id, input: [MessageCodec.encode(new HumanMessage("ask"))], model: { providerId: "mock", modelId: "test" } });
    await expect(harness.collect(first)).rejects.toThrow();
    const [stored] = (await harness.records(first.id!)).attempts;
    expect(stored).toMatchObject({ status: "failed", error: { code: "InvalidKey" } });
    lost = false;
    recovering = true;
    const recovered = harness.collect(harness.admit({ kind: "recover", threadId: thread.id, streamId: first.id! }));
    if (policy) await recovered;
    else await expect(recovered).rejects.toMatchObject({ code: "RecoveryRequired" });
    expect(asked).toEqual([{ attemptId: stored!.id, error: stored!.error }]);
    const { attempts, stream } = await harness.records(first.id!);
    expect(attempts.find(({ id }) => id === stored!.id)).toEqual(stored);
    expect([stream.status, attempts.length]).toEqual(policy ? ["completed", 2] : ["interrupted", 1]);
  } finally {
    await harness.dispose();
  }
});
