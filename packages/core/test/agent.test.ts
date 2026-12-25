import { z } from "zod";
import { getThread } from "../src/state/thread-operations.js";
import { stream as streamHooks } from "../src/index.js";
import { expect, it } from "vitest";
import {
  Agent,
  Controller,
  HumanMessage,
  defineInterruption,
  ToolDecision,
} from "../src/index.js";
import { fixture, fixtureRef } from "./test-fixture.js";
import { MockModel } from "../src/testing/index.js";
it("delegates stream and generate to canonical execution and preserves default selection", async () => {
  const { agent, controller, provider } = await fixture([
    { text: "first", usage: { inputTokens: 5, outputTokens: 3 } },
    { text: "second" },
  ]);
  try {
    const outcome = await agent.generate(new HumanMessage("ask"), {
      model: { ...fixtureRef, modelId: "alternate" },
      scope: { user: "u" },
    });
    expect(outcome.status).toBe("completed");
    expect(outcome.messages[0]!.content[0]).toMatchObject({ text: "first" });
    expect(outcome.usage.metrics.outputTokens.knownTotal).toBe(3);
    const stream = agent.stream(new HumanMessage("next"));
    const events = [];
    for await (const event of stream) events.push(event);
    expect(events.some((e) => e.type === streamHooks.end)).toBe(true);
    expect(provider.calls.map((c) => c.model.modelId)).toEqual([
      "alternate",
      "test",
    ]);
    expect((await getThread(controller, outcome.threadId))!.scope()).toEqual({
      user: "u",
    });
  } finally {
    await controller.dispose();
  }
});
it("returns suspended generate with durable interrupt and does not wait for a response", async () => {
  const approval = defineInterruption({
    id: "ask",
    version: 1,
    responseSchema: z.coerce.boolean(),
    resolve: () => ToolDecision.allow(),
  });
  const { agent, controller } = await fixture(
    [],
    [
      {
        id: "approval",
        setup(beavory) {
          beavory.interruptions.register(approval);
          beavory.hook(streamHooks.before, (_e, context) =>
            context.suspend(approval),
          );
        },
      },
    ],
  );
  try {
    const result = await agent.generate(new HumanMessage("ask"));
    expect(result.status).toBe("suspended");
    expect(result.interrupt!.streamId).toBe(result.streamId);
    expect(
      (await (await getThread(controller, result.threadId))!.snapshot())
        .activeStreamId,
    ).toBe(result.streamId);
  } finally {
    await controller.dispose();
  }
});
it("keeps legacy model references dependent on an explicitly registered provider", async () => {
  const agent = new Agent({
    id: "a",
    model: { providerId: "test", modelId: "test" },
  });
  expect(() => agent.stream(new HumanMessage("ask"))).toThrow();
  const controller = new Controller({ id: "r", agent });
  expect(() => agent.stream(new HumanMessage("ask"))).toThrow();
  await controller.initialize();
  expect(() => agent.stream(new HumanMessage("ask"))).toThrowError(
    expect.objectContaining({ code: "MissingProvider" }),
  );
  await controller.dispose();
});

it("describes its contextSchema input as contextJsonSchema, null without one", () => {
  const model = new MockModel([]);
  const withContext = new Agent({ id: crypto.randomUUID(), model, contextSchema: z.object({ tenant: z.string(), plan: z.string().default("free") }) });
  expect(withContext.contextJsonSchema).toMatchObject({ type: "object", properties: { tenant: { type: "string" }, plan: { type: "string" } }, required: ["tenant"] });
  expect(Object.isFrozen(withContext.contextJsonSchema)).toBe(true);
  expect(new Agent({ id: crypto.randomUUID(), model }).contextJsonSchema).toBeNull();
  // Like a tool's or a graph's schemas: an input JSON Schema cannot describe fails when the Agent is built.
  expect(() => new Agent({ id: crypto.randomUUID(), model, contextSchema: z.object({ at: z.date() }) }))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});

it("rejects a recover that is not an object or has any other key, like Graph and the server", async () => {
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([]) });
  const invalid = expect.objectContaining({ code: "InvalidConfiguration", message: "recover takes only { threadId, streamId }" });
  for (const recover of [{ threadId: "t", streamId: "s", extra: 1 }, null, "s", [], 1] as never[]) {
    await expect(agent.generate({ recover }), JSON.stringify(recover)).rejects.toEqual(invalid);
    expect(() => agent.stream({ recover }), JSON.stringify(recover)).toThrow(invalid);
  }
});

it("rejects both resume and recover, or neither set, with Choose resume or recover", async () => {
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([]) });
  const invalid = expect.objectContaining({ code: "InvalidConfiguration", message: "Choose resume or recover" });
  const both = { resume: { interrupt: { id: "i", threadId: "t" }, value: 1 }, recover: { threadId: "t", streamId: "s" } };
  for (const input of [both, { resume: undefined, recover: undefined }] as never[]) {
    await expect(agent.generate(input)).rejects.toEqual(invalid);
    expect(() => agent.stream(input)).toThrow(invalid);
  }
});

it("rejects a resume that is not { interrupt: { id, threadId }, value } with one message, like a malformed recover", async () => {
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([]) });
  const invalid = expect.objectContaining({ code: "InvalidConfiguration", message: "resume takes { interrupt: { id, threadId }, value }" });
  for (const resume of [null, {}, { interrupt: null, value: 1 }, "s", []] as never[]) {
    await expect(agent.generate({ resume }), JSON.stringify(resume)).rejects.toEqual(invalid);
    expect(() => agent.stream({ resume }), JSON.stringify(resume)).toThrow(invalid);
  }
});

it("ignores undefined limits on the Agent and on a call, and still rejects invalid ones", async () => {
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([{ text: "done" }]), limits: { maxTurns: undefined } });
  expect(agent.getLimits().maxTurns).toBe(32);
  expect(await agent.generate("hi", { limits: { maxTurns: undefined } })).toMatchObject({ status: "completed" });
  expect(() => new Agent({ id: crypto.randomUUID(), model: new MockModel([]), limits: { maxTurns: 0 } }))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
