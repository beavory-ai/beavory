import {
  tool as toolHooks,
  stream as streamHooks,
  model as modelHooks,
  turn as turnHooks,
} from "../../src/events/type.js";
import { z } from "zod";
import { expect, it } from "vitest";
import { MockRuntime } from "../../src/testing/mock-runtime.js";
import { defineInterruption } from "../../src/engine/interrupt.js";
import { ToolDecision } from "../../src/events/type.js";
import { AssistantMessage, HumanMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { defineTool } from "../../src/tools/tool.js";
import { BeavoryError } from "../../src/errors.js";
import { releaseSignals } from "../../src/engine/signal-delivery.js";
const Approval = defineInterruption({
  id: "approval.request",
  version: 1,
  payloadSchema: z.object({ question: z.string() }),
  responseSchema: z.object({ approved: z.boolean() }),
  resolve: (response) =>
    response.approved ? ToolDecision.allow() : ToolDecision.deny("declined"),
});
it("rejects a response schema JSON Schema cannot represent when defined", () => {
  expect(() =>
    defineInterruption({
      id: "dated",
      version: 1,
      responseSchema: z.object({ at: z.date() }),
      resolve: () => ToolDecision.allow(),
    }),
  ).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
it("keeps an interrupt pending when a JavaScript resolver returns a decision for another boundary", async () => {
  const invalid = defineInterruption({
    id: "invalid-decision", version: 1,
    responseSchema: z.unknown(),
    resolve: () => ({ decision: "retry" as const }),
  });
  const h = await MockRuntime.create({
    plugins: [{
      id: "invalid", setup(beavory) {
        beavory.interruptions.register(invalid);
        beavory.hook("stream.before", (_event, context) => context.suspend(invalid as any));
      }
    }]
  });
  try {
    const thread = await h.createThread();
    const first = h.admit({ kind: "input", threadId: thread.id, input: [MessageCodec.encode(new HumanMessage("hello"))], model: { providerId: "mock", modelId: "test" } });
    const paused = (await h.collect(first)).find(event => event.type === "stream.suspended")!;
    await expect(h.collect(h.admit({ kind: "resume", threadId: thread.id, interruptId: paused.payload.interrupt!.id, value: true }))).rejects.toMatchObject({ code: "InvalidData" });
    expect((await h.queries.getRecord("interrupts", thread.id, paused.payload.interrupt!.id))!.status).toBe("pending");
  } finally { await h.dispose(); }
});
it("suspends durably, validates before consume, and resumes past previous handlers", async () => {
  let executions = 0,
    before = 0,
    after = 0;
  const harness = await MockRuntime.create({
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
    plugins: [
      {
        id: "tools",
        setup(beavory) {
          beavory.tools.register(
            defineTool({
              name: "write",
              description: "write",
              inputSchema: z.object({}),
              execute: async () => {
                executions++;
                return "wrote";
              },
            }),
          );
        },
      },
      {
        id: "approval",
        setup(beavory) {
          beavory.interruptions.register(Approval);
          beavory.hook(toolHooks.before, () => {
            before++;
            return ToolDecision.allow();
          });
          beavory.hook(toolHooks.before, (_event, context) =>
            context.suspend(Approval, { question: "allow?" }),
          );
          beavory.hook(toolHooks.before, () => {
            after++;
            return ToolDecision.allow();
          });
        },
      },
    ],
  });
  try {
    const thread = await harness.createThread(),
      first = harness.admit({
        kind: "input",
        threadId: thread.id,
        input: [MessageCodec.encode(new HumanMessage("write"))],
        model: { providerId: "mock", modelId: "test" },
      });
    const events = await harness.collect(first),
      pending = events.find((e) => e.type === streamHooks.suspended)!;
    expect(pending).toBeDefined();
    expect(pending.payload.interrupt!.responseJsonSchema).toMatchObject({
      type: "object",
      properties: { approved: { type: "boolean" } },
    });
    expect(executions).toBe(0);
    expect(before).toBe(1);
    const interruptId = pending.payload.interrupt!.id;
    await expect(
      harness.collect(
        harness.admit({
          kind: "resume",
          threadId: thread.id,
          interruptId,
          value: { approved: "wrong" },
        }),
      ),
    ).rejects.toMatchObject({ code: "InvalidData" });
    expect(
      (await harness.queries.getRecord("interrupts", thread.id, interruptId))!
        .status,
    ).toBe("pending");
    const resumed = harness.admit({
      kind: "resume",
      threadId: thread.id,
      interruptId,
      value: { approved: true },
      model: { providerId: "mock", modelId: "alternate" },
    });
    const duplicate = harness.admit({
      kind: "resume",
      threadId: thread.id,
      interruptId,
      value: { approved: true },
    });
    const results = await Promise.allSettled([
      harness.collect(resumed),
      harness.collect(duplicate),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(
      (results.find((r) => r.status === "rejected") as PromiseRejectedResult)
        .reason.code,
    ).toBe("AlreadyResumed");
    expect(resumed.id).toBe(first.id);
    expect(resumed.handleId).not.toBe(first.handleId);
    expect(executions).toBe(1);
    expect(before).toBe(1);
    expect(after).toBe(1);
    expect(
      (await harness.records(first.id!)).attempts.map((a) => a.modelId),
    ).toEqual(["test", "alternate"]);
    await expect(
      harness.collect(
        harness.admit({
          kind: "resume",
          threadId: thread.id,
          interruptId,
          value: { approved: true },
        }),
      ),
    ).rejects.toMatchObject({ code: "AlreadyResumed" });
  } finally {
    await harness.dispose();
  }
});
it.each([
  streamHooks.before,
  modelHooks.select,
  turnHooks.decision,
  modelHooks.recover,
])("resumes supported decision boundary $id", async (boundary) => {
  const Resume = defineInterruption({
    id: "boundary.resume",
    version: 1,
    responseSchema: Approval.responseSchema,
    resolve: () => ({
      decision:
        boundary === modelHooks.recover
          ? ("retry" as const)
          : ("allow" as const),
    }),
  });
  let asks = 0;
  const harness = await MockRuntime.create({
    modelScripts:
      boundary === modelHooks.recover
        ? [
          { error: new BeavoryError("ProviderError", "fixture failure") },
          { text: "done" },
        ]
        : [{ text: "done" }],
    plugins: [
      {
        id: "boundary",
        setup(beavory) {
          beavory.interruptions.register(Resume);
          beavory.hook(boundary, (_event, context) => {
            asks++;
            return (context as import("../../src/engine/interrupt.js").DecisionHookContext).suspend(Resume);
          });
        },
      },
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
    const events = await harness.collect(stream),
      request = events.find((e) => e.type === streamHooks.suspended)!.payload
        .interrupt!;
    await harness.collect(
      harness.admit({
        kind: "resume",
        threadId: thread.id,
        interruptId: request.id,
        value: { approved: true },
      }),
    );
    expect(asks).toBe(1);
    expect((await harness.records(stream.id!)).stream.status).toBe("completed");
  } finally {
    await harness.dispose();
  }
});
it("ends a turn once across a turn.decision suspension", async () => {
  const Resume = defineInterruption({
    id: "turn.resume",
    version: 1,
    responseSchema: Approval.responseSchema,
    resolve: () => ({ decision: "allow" as const }),
  });
  const ends: unknown[] = [];
  const harness = await MockRuntime.create({
    modelScripts: [{ text: "done" }],
    plugins: [
      {
        id: "turn-boundary",
        setup(beavory) {
          beavory.interruptions.register(Resume);
          beavory.hook(turnHooks.end, (event) => {
            ends.push(event);
          });
          beavory.hook(turnHooks.decision, (_event, context) =>
            (context as import("../../src/engine/interrupt.js").DecisionHookContext).suspend(Resume),
          );
        },
      },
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
    const interrupt = (await harness.collect(stream)).find(
      (e) => e.type === streamHooks.suspended,
    )!.payload.interrupt!;
    const turn = (await harness.records(stream.id!)).turns[0]!;
    await harness.collect(
      harness.admit({
        kind: "resume",
        threadId: thread.id,
        interruptId: interrupt.id,
        value: { approved: true },
      }),
    );
    expect(ends).toHaveLength(1);
    const after = (await harness.records(stream.id!)).turns[0]!;
    expect(after.endedAt).toBe(turn.endedAt);
    expect(after.durationMs).toBe(turn.durationMs);
  } finally {
    await harness.dispose();
  }
});
it("lets a valid concurrent resume proceed after another caller's invalid response", async () => {
  const pause = defineInterruption({
    id: "concurrent.resume",
    version: 1,
    responseSchema: Approval.responseSchema,
    resolve: () => ({ decision: "allow" as const }),
  });
  const harness = await MockRuntime.create({
    modelScripts: [{ text: "done" }],
    plugins: [{
      id: "pause", setup(beavory) {
        beavory.interruptions.register(pause);
        beavory.hook(streamHooks.before, (_event, context) => context.suspend(pause));
      }
    }],
  });
  try {
    const thread = await harness.createThread(),
      stream = harness.admit({
        kind: "input",
        threadId: thread.id,
        input: [MessageCodec.encode(new HumanMessage("ask"))],
        model: { providerId: "mock", modelId: "test" },
      });
    const interruptId = (await harness.collect(stream)).find(
      (e) => e.type === streamHooks.suspended,
    )!.payload.interrupt!.id;
    // Simulate a restarted process, where no retained mailbox serializes resumes.
    releaseSignals(harness.agent, stream.id!);
    const invalid = harness.collect(harness.admit({ kind: "resume", threadId: thread.id, interruptId, value: true }));
    const valid = harness.collect(harness.admit({ kind: "resume", threadId: thread.id, interruptId, value: { approved: true } }));
    await expect(invalid).rejects.toMatchObject({ code: "InvalidData" });
    await valid;
    expect((await harness.records(stream.id!)).stream.status).toBe("completed");
  } finally {
    await harness.dispose();
  }
});
it("stores decision interrupts with kind decision", async () => {
  const harness = await MockRuntime.create({
    modelScripts: [
      {
        response: {
          message: MessageCodec.encode(
            new AssistantMessage([{ type: "tool-call", toolCallId: "c", toolName: "write", arguments: {} }]),
          ),
        },
      },
    ],
    plugins: [
      {
        id: "tools",
        setup(beavory) {
          beavory.tools.register(
            defineTool({ name: "write", description: "write", inputSchema: z.object({}), execute: async () => "wrote" }),
          );
        },
      },
      {
        id: "approval",
        setup(beavory) {
          beavory.interruptions.register(Approval);
          beavory.hook(toolHooks.before, (_event, context) => context.suspend(Approval, { question: "allow?" }));
        },
      },
    ],
  });
  try {
    const thread = await harness.createThread(),
      events = await harness.collect(
        harness.admit({
          kind: "input",
          threadId: thread.id,
          input: [MessageCodec.encode(new HumanMessage("write"))],
          model: { providerId: "mock", modelId: "test" },
        }),
      ),
      pending = events.find((e) => e.type === streamHooks.suspended)!,
      stored = (await harness.queries.getRecord("interrupts", thread.id, pending.payload.interrupt!.id))!;
    expect(stored.kind).toBe("decision");
    expect(stored.responseJsonSchema).toEqual(Approval.responseJsonSchema);
  } finally {
    await harness.dispose();
  }
});
