import { afterEach, expect, it, vi } from "vitest";
import { Agent, Controller, type ModelProviderRegistration } from "@beavory/core";
import { OpenAIPlugin } from "../src/plugin.js";
import { OpenAIChat } from "../src/provider.js";
import { resetProfilesForTest } from "../src/profiles.js";
import { PluginHost } from "../../core/src/plugins/host.js";
import { ModelRegistry } from "../../core/src/models/registry.js";

const BUNDLED_MODEL = "gpt-4.1";
const OPENROUTER = "https://openrouter.ai/api/v1";
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetProfilesForTest();
});

async function attach(plugin: OpenAIPlugin) {
  const host = new PluginHost();
  await host.attach(plugin);
  const registration = host.registrations().find((entry) => entry.kind === "provider");
  if (registration?.kind !== "provider") throw Error("Missing provider registration");
  return { host, provider: registration.value as ModelProviderRegistration };
}

it("reads bundled profiles for plugin models without requests", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  let calls = 0;
  const { host, provider } = await attach(
    new OpenAIPlugin({
      apiKey: "fixture",
      connectionId: "main",
      fetch: async () => {
        calls++;
        return Response.json({});
      },
    }),
  );
  try {
    expect(provider.id).toBe("openai");
    const model = provider.create(BUNDLED_MODEL) as OpenAIChat;
    expect(model.profile().contextWindow).not.toBeNull();
    expect(model.profile()).toEqual(
      new OpenAIChat({ apiKey: "fixture", model: BUNDLED_MODEL, connectionId: "main" }).profile(),
    );
    expect(calls).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await host.dispose();
  }
});

it("matches profiles by the gateway's real base URL, not its hashed identity", async () => {
  vi.stubEnv("OPENAI_BASE_URL", "https://gateway.example.test/v1?token=fixture");
  const model = new OpenAIChat({ apiKey: "fixture", model: BUNDLED_MODEL });
  const { host, provider } = await attach(new OpenAIPlugin({ apiKey: "fixture" }));
  try {
    expect(model.profile().contextWindow).toBeNull();
    const created = provider.create(BUNDLED_MODEL) as OpenAIChat;
    expect(created.connection?.endpoint).toMatch(/^sha256:/);
    expect(created.connection?.endpoint).toBe(model.connection?.endpoint);
    expect(created.profile().contextWindow).toBeNull();
    const credentialed = new OpenAIChat({
      apiKey: "fixture",
      model: BUNDLED_MODEL,
      baseURL: "https://user:secret@api.openai.com/v1",
    });
    expect(credentialed.connection?.endpoint).toMatch(/^sha256:/);
    expect(credentialed.profile().contextWindow).not.toBeNull();
  } finally {
    await host.dispose();
  }
});

it("gives a gateway plugin's Controller-obtained models the gateway's profiles, empty before a refresh", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({
    openai: { id: "openai", models: { [BUNDLED_MODEL]: { name: "GPT fixture" } } },
    openrouter: {
      id: "openrouter",
      api: OPENROUTER,
      models: { "vendor/one": { name: "One", limit: { context: 222 } }, "vendor/two": { name: "Two" } },
    },
  }));
  vi.stubGlobal("fetch", fetch);
  const controller = new Controller({
    id: "gateway",
    agent: new Agent({ id: "gateway", model: "openai/vendor/one" }),
    plugins: [new OpenAIPlugin({ apiKey: "fixture", baseURL: OPENROUTER })],
  });
  await controller.initialize();
  try {
    const session = await controller.createSession();
    expect(session.model.info().profile).toMatchObject({ modelId: "vendor/one", name: null, contextWindow: null });
    expect(session.model.list().map(({ id }) => id)).toEqual(["openai/vendor/one"]);
    await session.model.switch(BUNDLED_MODEL);
    expect(session.model.info().profile.metadata.completeness).toBe("unavailable");
    expect(session.model.list()).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
    await session.model.switch("openai/vendor/one");
    // Profile data is process-wide: a developer-constructed model's refresh reaches the Controller's.
    await new OpenAIChat({ apiKey: "fixture", model: "vendor/one", baseURL: OPENROUTER }).refreshProfile();
    expect(session.model.info().profile).toMatchObject({ name: "One", contextWindow: 222 });
    expect(session.model.list().map(({ id }) => id)).toEqual(["openai/vendor/one", "openai/vendor/two"]);
  } finally {
    await controller.dispose();
  }
});

it("hands a gateway plugin's adapter profiles through a registry handle obtained by id", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>(async () => Response.json({
    openai: { id: "openai", models: { [BUNDLED_MODEL]: { name: "GPT fixture" } } },
    openrouter: {
      id: "openrouter",
      api: OPENROUTER,
      models: { "vendor/one": { name: "One", limit: { context: 222 } }, "vendor/two": { name: "Two" } },
    },
  })));
  const { host, provider } = await attach(new OpenAIPlugin({ apiKey: "fixture", baseURL: OPENROUTER }));
  const registry = new ModelRegistry();
  try {
    registry.registerProvider(provider);
    const model = registry.get({ providerId: "openai", modelId: "vendor/one" });
    const adapter = provider.create("vendor/one") as OpenAIChat;
    expect(model.profile()).toMatchObject({ modelId: "vendor/one", name: null, contextWindow: null });
    expect(model.profile()).toEqual(adapter.profile());
    expect(model.models?.().map((profile) => profile.modelId)).toEqual(["vendor/one"]);
    await expect(model.refreshProfile()).resolves.toMatchObject({ name: "One", contextWindow: 222 });
    expect(model.profile()).toEqual(adapter.profile());
    expect(model.models?.()).toEqual(adapter.models());
    expect(model.models?.().map((profile) => profile.modelId)).toEqual(["vendor/one", "vendor/two"]);
  } finally {
    registry.dispose();
    await host.dispose();
  }
});
