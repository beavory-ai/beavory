import { afterEach, expect, it, vi } from "vitest";
import type { ModelProviderRegistration } from "@tessar/core";
import { OpenAIPlugin } from "../src/plugin.js";
import { OpenAIChat } from "../src/provider.js";
import { PluginHost } from "../../core/src/plugins/host.js";

const BUNDLED_MODEL = "gpt-4.1";
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function attach(plugin: OpenAIPlugin) {
  const host = new PluginHost();
  await host.attach(plugin);
  const registration = host.registrations().find((entry) => entry.kind === "provider");
  if (registration?.kind !== "provider") throw Error("Missing provider registration");
  return { host, provider: registration.value as ModelProviderRegistration };
}

it("reads bundled profiles for plugin models without requests or catalog mapping", async () => {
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
    expect(provider.catalogModelRef).toBeUndefined();
    expect(provider.catalogMappingVersion).toBeUndefined();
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
    expect(provider.endpoint).toMatch(/^sha256:/);
    expect(provider.endpoint).toBe(model.connection?.endpoint);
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
