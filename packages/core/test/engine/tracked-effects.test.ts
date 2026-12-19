import { z } from "zod";
import { expect, it } from "vitest";
import { AgentHarness } from "../../src/testing/harness.js";
import { defineEffect } from "../../src/engine/tracked-effects.js";
import { AssistantMessage, HumanMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { defineTool } from "../../src/tools/tool.js";
import { normalizeInstruction } from "../../src/instructions/instruction.js";
import { TessarError } from "../../src/errors.js";
import { Agent } from "../../src/agent.js";
import { ScriptedProvider } from "../../src/testing/scripted-provider.js";
const call = (toolCallId = "c") => ({
  response: {
    message: MessageCodec.encode(
      new AssistantMessage([
        { type: "tool-call", toolCallId, toolName: "work", arguments: {} },
      ]),
    ),
    usage: undefined,
  },
});
const model = { providerId: "scripted", modelId: "test" };
it("tracks auxiliary model attempts under their originating tool", async () => {
  const harness = await AgentHarness.create({
    modelScripts: [
      call(),
      { text: "aux", usage: { inputTokens: 20, outputTokens: 2 } },
      { text: "done", usage: { inputTokens: 10, outputTokens: 1 } },
    ],
    plugins: [
      {
        id: "work",
        setup(tessar) {
          tessar.tools.register(
            defineTool({
              name: "work",
              description: "work",
              inputSchema: z.object({}),
              execute: async (_input, context) => {
                for await (const _chunk of context.models.stream({
                    model,
                    instructions: normalizeInstruction("aux"),
                    messages: [],
                    tools: [],
                  })) {
                }
                return "aux completed";
              },
            }),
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
        model,
      });
    await harness.collect(stream);
    const records = await harness.records(stream.id!);
    expect(records.attempts.map((a) => a.purpose)).toEqual([
      "primary",
      "auxiliary",
      "primary",
    ]);
    expect(records.attempts[1]!.parentToolExecutionId).toBe(
      records.tools[0]!.id,
    );
    expect(records.stream.directUsage.metrics.inputTokens.knownTotal).toBe(30);
    expect(records.tools[0]!.status).toBe("succeeded");
  } finally {
    await harness.dispose();
  }
});
it("requires reconciliation for unknown effects and does not invoke the executor again", async () => {
  let calls = 0;
  const errors: string[] = [];
  const Effect = defineEffect({
    id: "effect.unknown",
    version: 1,
    inputSchema: z.object({}),
    outputSchema: z.object({}),
    execute: async () => {
      calls++;
      throw new TessarError("StorageUnavailable", "external ack lost");
    },
  });
  const harness = await AgentHarness.create({
    modelScripts: [call(), { text: "done" }],
    plugins: [
      {
        id: "work",
        setup(tessar) {
          tessar.effects.register(Effect);
          tessar.tools.register(
            defineTool({
              name: "work",
              description: "work",
              inputSchema: z.object({}),
              execute: async (_input, context) => {
                for (let n = 0; n < 2; n++)
                  try {
                    await context.effects.execute(Effect, {}, { key: "once" });
                  } catch (error) {
                    errors.push((error as TessarError).code);
                  }
                return "unknown outcome was reported to host";
              },
            }),
          );
        },
      },
    ],
  });
  try {
    const thread = await harness.createThread();
    await harness.collect(
      harness.admit({
        kind: "input",
        threadId: thread.id,
        input: [MessageCodec.encode(new HumanMessage("ask"))],
        model,
      }),
    );
    expect(calls).toBe(1);
    expect(errors).toEqual(["RecoveryRequired", "RecoveryRequired"]);
  } finally {
    await harness.dispose();
  }
});
it("commits typed effect outcomes and reuses completed results by stable key", async () => {
  let writes = 0;
  const Effect = defineEffect({
    id: "effect.write",
    version: 1,
    inputSchema: z.object({ value: z.number() }),
    outputSchema: z.object({ value: z.number() }),
    execute: async (input) => {
      writes++;
      return { value: input.value + 1 };
    },
  });
  const harness = await AgentHarness.create({
    modelScripts: [call(), { text: "done" }],
    plugins: [
      {
        id: "work",
        setup(tessar) {
          tessar.effects.register(Effect);
          tessar.tools.register(
            defineTool({
              name: "work",
              description: "work",
              inputSchema: z.object({}),
              execute: async (_input, context) => {
                expect(
                  await context.effects.execute(
                    Effect,
                    { value: 1 },
                    { key: "once" },
                  ),
                ).toEqual({ value: 2 });
                expect(
                  await context.effects.execute(
                    Effect,
                    { value: 1 },
                    { key: "once" },
                  ),
                ).toEqual({ value: 2 });
                await expect(
                  context.effects.execute(
                    Effect,
                    { value: 9 },
                    { key: "once" },
                  ),
                ).rejects.toMatchObject({ code: "EffectKeyConflict" });
                return "done";
              },
            }),
          );
        },
      },
    ],
  });
  try {
    const thread = await harness.createThread();
    const stream = harness.admit({
      kind: "input",
      threadId: thread.id,
      input: [MessageCodec.encode(new HumanMessage("ask"))],
      model,
    });
    await harness.collect(stream);
    expect(writes).toBe(1);
    const effectStatuses = (await harness.backend.checkpoints.list(thread.id))
      .flatMap((checkpoint) => checkpoint.state.pluginStates)
      .filter((state) => state.namespace === "$effect:effect.write")
      .flatMap((state) => Object.values(state.data as Record<string, { status: string }>))
      .map((record) => record.status);
    expect(effectStatuses).toContain("dispatched");
    expect(effectStatuses).toContain("completed");
    expect(effectStatuses).not.toContain("pending");
    expect((await harness.records(stream.id!)).tools[0]!.status).toBe(
      "succeeded",
    );
  } finally {
    await harness.dispose();
  }
});
it("returns a completed effect's stored output on replay without parsing it again", async () => {
  let writes = 0;
  const Effect = defineEffect({
    id: "effect.length",
    version: 1,
    inputSchema: z.object({ text: z.string() }),
    outputSchema: z.string().transform((text) => text.length),
    execute: async (input) => {
      writes++;
      return input.text;
    },
  });
  const outputs: number[] = [];
  const harness = await AgentHarness.create({
    modelScripts: [call(), { text: "done" }],
    plugins: [
      {
        id: "work",
        setup(tessar) {
          tessar.effects.register(Effect);
          tessar.tools.register(
            defineTool({
              name: "work",
              description: "work",
              inputSchema: z.object({}),
              execute: async (_input, context) => {
                for (let n = 0; n < 2; n++)
                  outputs.push(
                    await context.effects.execute(Effect, { text: "abc" }, { key: "once" }),
                  );
                return "done";
              },
            }),
          );
        },
      },
    ],
  });
  try {
    const thread = await harness.createThread();
    const stream = harness.admit({
      kind: "input",
      threadId: thread.id,
      input: [MessageCodec.encode(new HumanMessage("ask"))],
      model,
    });
    await harness.collect(stream);
    expect(writes).toBe(1);
    expect(outputs).toEqual([3, 3]);
    expect((await harness.records(stream.id!)).tools[0]!.status).toBe("succeeded");
  } finally {
    await harness.dispose();
  }
});
it("lets plugins compose independent agents without a core child-execution protocol", async () => {
  let hookHasExecutions = false,
    toolHasExecutions = false;
  const worker = new Agent({
    id: "independent-worker",
    model: new ScriptedProvider([
      { text: "worker result", usage: { inputTokens: 20, outputTokens: 0 } },
    ]),
  });
  const harness = await AgentHarness.create({
    modelScripts: [
      { ...call(), usage: { inputTokens: 10, outputTokens: 0 } },
      { text: "done", usage: { inputTokens: 0, outputTokens: 0 } },
    ],
    plugins: [
      {
        id: "work",
        setup(tessar) {
          tessar.agent.register(worker);
          tessar.hook("context.prepare", (event, context) => {
            hookHasExecutions ||= "executions" in context;
            return event.payload;
          });
          tessar.tools.register(
            defineTool({
              name: "work",
              description: "work",
              inputSchema: z.object({}),
              execute: async (_input, context) => {
                toolHasExecutions = "executions" in context;
                const result = await worker.generate("independent task");
                expect(result.usage.metrics.inputTokens.knownTotal).toBe(20);
                return "worker completed";
              },
            }),
          );
        },
      },
    ],
  });
  try {
    const thread = await harness.createThread();
    const stream = harness.admit({
      kind: "input",
      threadId: thread.id,
      input: [MessageCodec.encode(new HumanMessage("parent"))],
      model,
    });
    await harness.collect(stream);
    const records = await harness.records(stream.id!);
    expect(records.stream.status).toBe("completed");
    expect(records.stream.directUsage.metrics.inputTokens.knownTotal).toBe(10);
    expect(hookHasExecutions).toBe(false);
    expect(toolHasExecutions).toBe(false);
    expect(records.stream).not.toHaveProperty("inclusiveUsage");
    expect(records.stream).not.toHaveProperty("parentStreamId");
    expect(records.tools[0]!.status).toBe("succeeded");
  } finally {
    await harness.dispose();
  }
});
it("runs an effect at most once per key across streams of the same Thread", async () => {
  let writes = 0;
  const inputs = [1, 1, 9];
  const outcomes: unknown[] = [];
  const Effect = defineEffect({
    id: "effect.charge",
    version: 1,
    inputSchema: z.object({ amount: z.number() }),
    outputSchema: z.object({ receipt: z.number() }),
    execute: async () => ({ receipt: ++writes }),
  });
  const harness = await AgentHarness.create({
    modelScripts: inputs.flatMap((_, n) => [call("c" + n), { text: "done" }]),
    plugins: [
      {
        id: "work",
        setup(tessar) {
          tessar.effects.register(Effect);
          tessar.tools.register(
            defineTool({
              name: "work",
              description: "work",
              inputSchema: z.object({}),
              execute: async (_input, context) => {
                const amount = inputs[outcomes.length]!;
                try {
                  outcomes.push(
                    await context.effects.execute(Effect, { amount }, { key: "order-1" }),
                  );
                } catch (error) {
                  outcomes.push((error as TessarError).code);
                }
                return "done";
              },
            }),
          );
        },
      },
    ],
  });
  try {
    const thread = await harness.createThread();
    for (const _ of inputs)
      await harness.collect(
        harness.admit({
          kind: "input",
          threadId: thread.id,
          input: [MessageCodec.encode(new HumanMessage("charge"))],
          model,
        }),
      );
    expect(writes).toBe(1);
    expect(outcomes).toEqual([{ receipt: 1 }, { receipt: 1 }, "EffectKeyConflict"]);
  } finally {
    await harness.dispose();
  }
});
it("does not poison an effect key when execute succeeded but its output is invalid", async () => {
  let executions = 0,
    reconciles = 0;
  const outcomes: unknown[] = [];
  const Effect = defineEffect({
    id: "effect.invalid-output",
    version: 1,
    inputSchema: z.object({}),
    outputSchema: z.object({ receipt: z.number() }),
    execute: async () => {
      executions++;
      return { receipt: "not-a-number" } as unknown as { receipt: number };
    },
    reconcile: async () => {
      reconciles++;
      return { status: "completed", output: { receipt: 7 } };
    },
  });
  const harness = await AgentHarness.create({
    modelScripts: [call(), { text: "done" }],
    plugins: [
      {
        id: "work",
        setup(tessar) {
          tessar.effects.register(Effect);
          tessar.tools.register(
            defineTool({
              name: "work",
              description: "work",
              inputSchema: z.object({}),
              execute: async (_input, context) => {
                for (let n = 0; n < 2; n++)
                  try {
                    outcomes.push(await context.effects.execute(Effect, {}, { key: "once" }));
                  } catch (error) {
                    outcomes.push((error as Error).name);
                  }
                return "done";
              },
            }),
          );
        },
      },
    ],
  });
  try {
    const thread = await harness.createThread();
    await harness.collect(
      harness.admit({
        kind: "input",
        threadId: thread.id,
        input: [MessageCodec.encode(new HumanMessage("ask"))],
        model,
      }),
    );
    expect(executions).toBe(1);
    expect(reconciles).toBe(1);
    expect(outcomes).toEqual(["ZodError", { receipt: 7 }]);
  } finally {
    await harness.dispose();
  }
});
it("turns a plain error thrown by an effect inside a tool into a tool failure the model sees", async () => {
  const Effect = defineEffect({
    id: "effect.declined",
    version: 1,
    inputSchema: z.object({}),
    outputSchema: z.object({}),
    execute: async () => {
      throw new Error("card declined");
    },
  });
  const harness = await AgentHarness.create({
    modelScripts: [call(), { text: "done" }],
    plugins: [
      {
        id: "work",
        setup(tessar) {
          tessar.effects.register(Effect);
          tessar.tools.register(
            defineTool({
              name: "work",
              description: "work",
              inputSchema: z.object({}),
              execute: async (_input, context) => {
                await context.effects.execute(Effect, {}, { key: "once" });
                return "unreachable";
              },
            }),
          );
        },
      },
    ],
  });
  try {
    const thread = await harness.createThread();
    const stream = harness.admit({
      kind: "input",
      threadId: thread.id,
      input: [MessageCodec.encode(new HumanMessage("ask"))],
      model,
    });
    await harness.collect(stream);
    const records = await harness.records(stream.id!);
    expect(records.stream.status).toBe("completed");
    expect(records.tools[0]!.status).toBe("failed");
    expect(records.tools[0]!.error).toMatchObject({ source: "tool", toolName: "work" });
    expect(JSON.stringify(records.tools[0]!.result)).toContain("Tool failed: card declined");
  } finally {
    await harness.dispose();
  }
});
