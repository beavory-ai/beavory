import { expect, it } from "vitest";
import { ModelRegistry } from "../../src/models/registry.js";
import { ProfileResolver } from "../../src/models/resolver.js";
import type { ModelAdapter } from "../../src/models/contract.js";

const plain = (providerId: string) => (modelId: string): ModelAdapter => ({
  ref: { providerId, modelId },
  validate() { },
  async *stream() { },
});

it("keeps the last resolved fields and marks them stale when a later metadata fetch fails", async () => {
  let now = "2026-10-15T00:00:00.000Z",
    calls = 0;
  const registry = new ModelRegistry({ clock: { now: () => now } });
  registry.registerProvider({
    id: "p",
    create: plain("p"),
    metadata: {
      resolve: async () => {
        if (++calls > 1) throw Error("offline");
        return { name: "known", providerName: "Provider", contextWindow: 100, efforts: ["low", "high"], capabilities: { tools: true } };
      },
    },
  });
  try {
    const model = registry.get({ providerId: "p", modelId: "x" });
    await model.refreshProfile();
    now = "2026-10-16T00:00:00.000Z";
    await model.refreshProfile();
    expect(model.profile()).toMatchObject({
      name: "known",
      providerName: "Provider",
      contextWindow: 100,
      efforts: ["low", "high"],
      capabilities: { tools: true },
      pricing: null,
      metadata: { freshness: "stale", fetchedAt: "2026-10-15T00:00:00.000Z" },
    });
    expect(model.profile().metadata.provenance.contextWindow).toBe("provider:p");
  } finally { registry.dispose(); }
});

it("reports unknown after a failed first fetch and fetches again on the next refresh", async () => {
  let calls = 0;
  const resolver = new ProfileResolver();
  const ref = { providerId: "p", modelId: "x" };
  const provider = {
    id: "p",
    create: plain("p"),
    metadata: {
      resolve: async () => {
        if (++calls === 1) throw Error("offline");
        return { name: "recovered" };
      },
    },
  };
  expect((await resolver.resolve(ref, provider)).metadata.freshness).toBe("unknown");
  expect((await resolver.resolve(ref, provider)).name).toBe("recovered");
  expect(resolver.current(ref, provider).name).toBe("recovered");
  expect(calls).toBe(2);
});

it("retains tiered pricing conditions from provider metadata", async () => {
  const registry = new ModelRegistry();
  registry.registerProvider({
    id: "tiered",
    create: plain("tiered"),
    metadata: {
      resolve: async () => ({
        pricing: {
          currency: "USD",
          basis: "million-tokens",
          type: "tiered",
          input: 1,
          output: 2,
          cacheRead: null,
          cacheWrite: null,
          reasoning: null,
          tiers: [{ condition: { contextTokens: { gt: 200000 } }, rates: { input: 3, output: 4 } }],
        },
      }),
    },
  });
  try {
    const model = registry.get({ providerId: "tiered", modelId: "x" });
    await model.refreshProfile();
    expect(model.profile().pricing!.type).toBe("tiered");
    expect(model.profile().pricing!.tiers![0]!.condition).toEqual({ contextTokens: { gt: 200000 } });
  } finally { registry.dispose(); }
});
