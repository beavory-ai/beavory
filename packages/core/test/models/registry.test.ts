import { expect, it, vi } from "vitest";
import { queryObjects } from "node:v8";
import { MAX_MODEL_HANDLES, ModelRegistry } from "../../src/models/registry.js";
import { emptyProfile, MAX_CACHED_PROFILES, ProfileResolver } from "../../src/models/resolver.js";
import type { ModelAdapter } from "../../src/models/contract.js";

/** An adapter without profiles of its own: the registry resolves them through `metadata`. */
const plain = (providerId: string) => (modelId: string): ModelAdapter => ({
  ref: { providerId, modelId },
  validate() { },
  async *stream() { },
});
it("releases provider factories and model handles on shutdown", async () => {
  class Provider { readonly id = "owned"; create = plain("owned"); }
  const registry = new ModelRegistry();
  async function seed() {
    registry.registerProvider(new Provider());
    await registry.get({ providerId: "owned", modelId: "m" }).refreshProfile();
  }
  await seed(); registry.dispose();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(queryObjects(Provider)).toBe(0);
});

it("removes a detached provider's cached and in-flight profiles without clearing a replacement", async () => {
  const registry = new ModelRegistry();
  const gate = Promise.withResolvers<void>();
  try {
    const remove = registry.registerProvider({
      id: "reloadable", create: plain("reloadable"), metadata: { async resolve() { await gate.promise; return { name: "old" }; } },
    });
    const old = registry.get({ providerId: "reloadable", modelId: "m" });
    const pending = old.refreshProfile();
    remove();
    registry.registerProvider({
      id: "reloadable", create: plain("reloadable"), metadata: { async resolve() { return { name: "new" }; } },
    });
    const current = registry.get({ providerId: "reloadable", modelId: "m" });
    const replacement = current.refreshProfile();
    gate.resolve(); await Promise.all([pending, replacement]);
    expect(current.profile().name).toBe("new");
    expect(registry.resolver.cache.size).toBe(1);
  } finally { gate.resolve(); registry.dispose(); }
});

it("does not retain profiles after repeated provider removal", async () => {
  const registry = new ModelRegistry();
  try {
    for (let index = 0; index < 10; index++) {
      const remove = registry.registerProvider({
        id: "reloadable", create: plain("reloadable"),
        metadata: { async resolve() { return { name: "profile" }; } },
      });
      await registry.get({ providerId: "reloadable", modelId: "m" }).refreshProfile();
      remove();
    }
    expect(registry.resolver.cache.size).toBe(0);
  } finally { registry.dispose(); }
});

it.each([false, true])("isolates profiles for separate connections (concurrent: %s)", async concurrent => {
  const registry = new ModelRegistry();
  const gate = Promise.withResolvers<void>();
  registry.registerProvider({
    id: "custom", create: plain("custom"),
    metadata: {
      async resolve(ref) {
        await gate.promise;
        return { contextWindow: ref.connectionId === "a" ? 1000 : 2000 };
      }
    },
  });
  try {
    const a = registry.get({ providerId: "custom", modelId: "model", connectionId: "a" });
    const first = a.refreshProfile();
    if (!concurrent) { gate.resolve(); await first; }
    const b = registry.get({ providerId: "custom", modelId: "model", connectionId: "b" });
    const second = b.refreshProfile();
    gate.resolve();
    await Promise.all([first, second]);
    expect(a.profile()).toMatchObject({ connectionId: "a", contextWindow: 1000 });
    expect(b.profile()).toMatchObject({ connectionId: "b", contextWindow: 2000 });
  } finally { gate.resolve(); registry.dispose(); }
});

it("forgets retained connections when a provider is detached or replaced", () => {
  const registry = new ModelRegistry();
  const adapter = (endpoint: string): import("../../src/models/contract.js").ModelAdapter => ({
    ref: { providerId: "custom", modelId: "model", connectionId: "named" },
    connection: { providerId: "custom", connectionId: "named", protocol: "test", endpoint },
    validate() { }, async *stream() { },
  });
  try {
    const old = adapter("old"), remove = registry.registerProvider({ id: "custom", create: () => old });
    registry.retain(old);
    expect(() => registry.retain(adapter("different"))).toThrowError(expect.objectContaining({ code: "ModelContextIncompatible" }));
    remove();
    expect(() => registry.resolve(old.ref)).toThrowError(expect.objectContaining({ code: "MissingProvider" }));
    const next = adapter("new");
    registry.registerProvider({ id: "custom", create: () => next });
    expect(registry.resolve(next.ref)).toBe(next);
  } finally { registry.dispose(); }
});
it("resolves metadata on refreshProfile() while its synchronous getter remains immutable", async () => {
  let calls = 0;
  const registry = new ModelRegistry();
  registry.registerProvider({
    id: "custom",
    create: plain("custom"),
    metadata: {
      resolve: async () => {
        calls++;
        return { contextWindow: 1234, capabilities: { reasoning: true } };
      },
    },
  });
  const model = registry.get({ providerId: "custom", modelId: "new" }),
    before = model.profile();
  expect(calls).toBe(0);
  expect(before.contextWindow).toBeNull();
  expect(before.capabilities.reasoning).toBeNull();
  await model.refreshProfile();
  expect(calls).toBe(1);
  expect(model.profile().contextWindow).toBe(1234);
  expect(before.contextWindow).toBeNull();
  expect(Object.isFrozen(model.profile().capabilities)).toBe(true);
  registry.dispose();
});
it("keeps registries' caches isolated and unknown models available with partial profiles", async () => {
  const one = new ModelRegistry(),
    two = new ModelRegistry();
  one.registerProvider({
    id: "private",
    create: plain("private"),
    metadata: { resolve: async () => ({ name: "account one" }) },
  });
  two.registerProvider({
    id: "private",
    create: plain("private"),
    metadata: { resolve: async () => ({ name: "account two" }) },
  });
  const a = one.get({ providerId: "private", modelId: "custom" }),
    b = two.get({ providerId: "private", modelId: "custom" });
  await Promise.all([a.refreshProfile(), b.refreshProfile()]);
  expect(a.profile().name).toBe("account one");
  expect(b.profile().name).toBe("account two");
  expect(() => one.get({ providerId: "absent", modelId: "x" })).toThrow();
  one.dispose();
  two.dispose();
});

it("caps retained model handles and cached profiles", async () => {
  const registry = new ModelRegistry();
  try {
    registry.registerProvider({ id: "many", create: plain("many") });
    const first = registry.get({ providerId: "many", modelId: "m-0" });
    for (let index = 1; index <= MAX_MODEL_HANDLES; index++)
      registry.get({ providerId: "many", modelId: "m-" + index });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const handles = (registry as unknown as { handles: Map<string, unknown> }).handles;
    expect(handles.size).toBe(MAX_MODEL_HANDLES);
    expect(registry.get({ providerId: "many", modelId: "m-0" })).not.toBe(first);
    expect(registry.resolver.cache.size).toBeLessThanOrEqual(MAX_CACHED_PROFILES);
  } finally { registry.dispose(); }
});

it("delegates profile(), refreshProfile() and models() to an adapter that implements Model", async () => {
  const registry = new ModelRegistry();
  const ref = { providerId: "own", modelId: "m" };
  const profile = { ...emptyProfile(ref), name: "adapter" };
  const others = [profile, { ...emptyProfile({ ...ref, modelId: "n" }), name: "other" }];
  const refreshProfile = vi.fn(async () => profile);
  const resolve = vi.fn(async () => ({ name: "resolver" }));
  try {
    registry.registerProvider({
      id: "own",
      metadata: { resolve },
      create: (modelId) => ({
        ref: { ...ref, modelId }, validate() { }, async *stream() { },
        profile: () => profile, refreshProfile, models: () => others,
      }),
    });
    const model = registry.get(ref);
    expect(model.profile()).toBe(profile);
    const signal = new AbortController().signal;
    await expect(model.refreshProfile({ signal })).resolves.toBe(profile);
    expect(refreshProfile).toHaveBeenCalledOnce();
    expect(model.models?.()).toBe(others);
    expect(resolve).not.toHaveBeenCalled();
  } finally { registry.dispose(); }
});

it("keeps a late refresh of a replaced provider's handle apart from the replacement's refresh", async () => {
  const registry = new ModelRegistry();
  const gate = Promise.withResolvers<void>();
  try {
    const remove = registry.registerProvider({
      id: "p", create: plain("p"),
      metadata: { async resolve() { await gate.promise; return { name: "old" }; } },
    });
    const old = registry.get({ providerId: "p", modelId: "m" });
    remove();
    registry.registerProvider({
      id: "p", create: plain("p"),
      metadata: { async resolve() { await gate.promise; return { name: "new" }; } },
    });
    const replacement = registry.get({ providerId: "p", modelId: "m" });
    const late = old.refreshProfile(), current = replacement.refreshProfile();
    gate.resolve();
    expect((await late).name).toBeNull();
    expect((await current).name).toBe("new");
    expect(replacement.profile().name).toBe("new");
    expect(old.profile().name).toBeNull();
  } finally { gate.resolve(); registry.dispose(); }
});

it("never shares an in-flight resolution between two registrations of one provider id", async () => {
  const resolver = new ProfileResolver();
  const gate = Promise.withResolvers<void>();
  const ref = { providerId: "p", modelId: "m" };
  const registration = (name: string) => ({
    id: "p", create: plain("p"),
    metadata: { async resolve() { await gate.promise; return { name }; } },
  });
  const one = resolver.resolve(ref, registration("one")), two = resolver.resolve(ref, registration("two"));
  gate.resolve();
  expect((await one).name).toBe("one");
  expect((await two).name).toBe("two");
});

it("does not read an adapter's own profile for a ref on another connection", async () => {
  const registry = new ModelRegistry();
  const refreshProfile = vi.fn(async () => emptyProfile({ providerId: "own", modelId: "m" }));
  try {
    registry.registerProvider({
      id: "own",
      create: (modelId) => ({
        ref: { providerId: "own", modelId, connectionId: "plugin" }, validate() { }, async *stream() { },
        profile: () => ({ ...emptyProfile({ providerId: "own", modelId, connectionId: "plugin" }), name: "adapter" }),
        refreshProfile, models: () => [],
      }),
    });
    expect(registry.get({ providerId: "own", modelId: "m", connectionId: "plugin" }).profile().name).toBe("adapter");
    const other = registry.get({ providerId: "own", modelId: "m", connectionId: "other" });
    expect(other.profile()).toMatchObject({ connectionId: "other", name: null });
    expect(other.models).toBeUndefined();
    await other.refreshProfile();
    expect(refreshProfile).not.toHaveBeenCalled();
  } finally { registry.dispose(); }
});
