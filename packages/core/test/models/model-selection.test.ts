import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { Agent, Controller, resolveModelSelection } from "../../src/index.js";
import { ScriptedProvider } from "../../src/testing/scripted-provider.js";

const current = { providerId: "scripted", modelId: "test", connectionId: "endpoint" };

it("reads a bare id against the current model and a provider id before the first slash", () => {
  expect(resolveModelSelection("second", current)).toEqual({ ...current, modelId: "second" });
  expect(resolveModelSelection("scripted/second", current)).toEqual({ ...current, modelId: "second" });
  expect(resolveModelSelection("gateway/vendor/first", current)).toEqual({ providerId: "gateway", modelId: "vendor/first" });
  expect(resolveModelSelection("gateway/first", null)).toEqual({ providerId: "gateway", modelId: "first" });
  const ref = { providerId: "other", modelId: "x" };
  expect(resolveModelSelection(ref, current)).toBe(ref);
});

it("rejects a bare id with no current model and an empty provider or model id", () => {
  expect(() => resolveModelSelection("second", null)).toThrow(
    expect.objectContaining({ code: "InvalidConfiguration", message: expect.stringContaining("providerId/modelId") }),
  );
  for (const value of ["/second", "scripted/", " "])
    expect(() => resolveModelSelection(value, current)).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  expect(() => new Agent({ id: randomUUID(), model: "bare" })).toThrow(
    expect.objectContaining({ code: "InvalidConfiguration" }),
  );
});

async function controlled(model: string) {
  const provider = new ScriptedProvider(Array.from({ length: 8 }, () => ({ text: "answer" })));
  const other = Object.assign(new ScriptedProvider(Array.from({ length: 8 }, () => ({ text: "answer" }))), {
    ref: { providerId: "other", modelId: "test" },
  });
  const agent = new Agent({ id: randomUUID(), model });
  const controller = new Controller({
    id: randomUUID(),
    agent,
    plugins: [{
      id: "provider",
      setup(tessar) {
        tessar.models.register({ id: "scripted", create: (id) => provider.withModel(id) });
        tessar.models.register({ id: "other", create: (id) => other.withModel(id) });
      },
    }],
  });
  await controller.initialize();
  return { agent, controller, provider, other };
}

it("accepts a string model on the Agent, its calls and createSession", async () => {
  const { agent, controller, provider, other } = await controlled("scripted/test");
  try {
    expect(agent.getModel()).toBe("scripted/test");
    await agent.generate("default");
    await agent.generate("bare", { model: "second" });
    await agent.generate("other", { model: "other/third" });
    expect([...provider.calls, ...other.calls].map((call) => call.model.providerId + "/" + call.model.modelId)).toEqual([
      "scripted/test", "scripted/second", "other/third",
    ]);
    expect((await controller.createSession()).model.get()).toBe("scripted/test");
    expect((await controller.createSession({ model: "fourth" })).model.get()).toBe("scripted/fourth");
    expect((await controller.createSession({ model: "other/fifth" })).model.get()).toBe("other/fifth");
  } finally {
    await controller.dispose();
  }
});

it("switches a Session to any ModelSelection and validates its options as before", async () => {
  const { controller, provider } = await controlled("scripted/test");
  try {
    const session = await controller.createSession();
    await session.model.switch({ providerId: "other", modelId: "ref" }, { temperature: 0.2 });
    expect(session.model.info()).toMatchObject({ id: "other/ref", options: { temperature: 0.2 } });
    await session.model.switch(provider.withModel("adapter"));
    expect(session.model.get()).toBe("scripted/adapter");
    await session.model.switch("other/x", { temperature: 0.3 });
    expect(session.model.get()).toBe("other/x");
    await expect(session.model.switch("other/x", { apiKey: "secret" })).rejects.toMatchObject({ code: "UnsupportedOption" });
    await expect(session.model.switch("other/x", [] as never)).rejects.toMatchObject({ code: "InvalidConfiguration" });
  } finally {
    await controller.dispose();
  }
});

it("rejects a string model on a standalone Agent before any provider call", async () => {
  const agent = new Agent({ id: randomUUID(), model: "scripted/test" });
  try {
    await expect(agent.generate("hi")).rejects.toMatchObject({
      code: "InvalidConfiguration",
      message: expect.stringContaining("Controller"),
    });
  } finally {
    await agent.shutdown();
  }
  const provider = new ScriptedProvider([{ text: "answer" }]);
  const adapter = new Agent({ id: randomUUID(), model: provider });
  try {
    await expect(adapter.generate("hi", { model: "other/x" })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    expect(provider.calls).toEqual([]);
    // A bare id stays on the adapter, which changes model itself.
    expect((await adapter.generate("hi", { model: "second" })).status).toBe("completed");
    expect(provider.calls.map((call) => call.model.modelId)).toEqual(["second"]);
  } finally {
    await adapter.shutdown();
  }
});
