import { expect, it, vi } from "vitest";
import type { ModelProviderRegistration } from "@tessar/core";
import { OpenAIPlugin } from "../src/plugin.js";
import { OpenAIChat } from "../src/provider.js";
import { PluginHost } from "../../core/src/plugins/host.js";
it("uses catalog profiles without issuing empty provider metadata requests", async () => {
  let calls = 0;
  const plugin = new OpenAIPlugin({
    apiKey: "fixture",
    fetch: async () => {
      calls++;
      return Response.json({
        id: "x",
        object: "model",
        created: 1,
        owned_by: "fixture",
      });
    },
  });
  expect(plugin).toBeInstanceOf(OpenAIPlugin);
  const host = new PluginHost();
  await host.attach(plugin);
  const provider: any = host
    .registrations()
    .find((r) => r.kind === "provider")!.value;
  expect(provider.id).toBe("openai");
  const model = provider.create("x");
  expect((await model.refreshProfile()).modelId).toBe("x");
  expect(calls).toBe(0);
  expect(
    provider.catalogModelRef({ providerId: "openai", modelId: "x" }),
  ).toEqual({ providerId: "openai", modelId: "x" });
  await host.dispose();
  const custom = new PluginHost();
  await custom.attach(
    new OpenAIPlugin({
      apiKey: "fixture",
      baseURL: "https://custom.invalid/v1",
    }),
  );
  const other: any = custom
    .registrations()
    .find((r) => r.kind === "provider")!.value;
  expect(
    other.catalogModelRef({ providerId: "openai", modelId: "x" }),
  ).toBeNull();
  await custom.dispose();
});

it("uses the resolved gateway endpoint for plugin identity and direct catalog eligibility", async () => {
  vi.stubEnv("OPENAI_BASE_URL", "https://gateway.example.test/v1?token=fixture");
  const host = new PluginHost();
  try {
    const model = new OpenAIChat({ apiKey: "fixture", model: "gpt-4.1" });
    await host.attach(new OpenAIPlugin({ apiKey: "fixture" }));
    const registration = host.registrations().find((entry) => entry.kind === "provider");
    if (registration?.kind !== "provider") throw Error("Missing provider registration");
    const provider = registration.value as ModelProviderRegistration;
    expect(model.profile().contextWindow).toBeNull();
    expect(provider.catalogModelRef?.(model.ref)).toBeNull();
    expect(provider.endpoint).toMatch(/^sha256:/);
    expect(provider.endpoint).toBe(model.connection?.endpoint);
  } finally {
    vi.unstubAllEnvs();
    await host.dispose();
  }
});
