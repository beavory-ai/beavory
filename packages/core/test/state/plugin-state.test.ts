import { expect, it } from "vitest";
import { z } from "zod";
import {
  PluginStateAccess,
  definePluginState,
} from "../../src/state/plugin-state.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import { ThreadService } from "../../src/state/threads.js";
import { ForkService } from "../../src/state/fork.js";
import { HumanMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { MockRuntime } from "../../src/testing/mock-runtime.js";
import type { StorageBackend } from "../../src/state/storage-ports.js";
import type { Plugin } from "../../src/plugins/context.js";

const counterSchema = z.object({ count: z.number() });
const labelledSchema = z.object({ count: z.number(), label: z.string().default("none") });
const invalidState = (namespace: string) => ({
  code: "InvalidData",
  details: expect.objectContaining({ target: "state", namespace }),
});

it("stages immutable versioned plugin data and migrates without mutating old snapshot", async () => {
  const definition = definePluginState({
    pluginId: "test",
    namespace: "counter",
    version: 2,
    schema: counterSchema,
    initial: { count: 0 },
    migrate: (data) => ({ count: (data as { count: number }).count + 1 }),
  });
  const old = {
    pluginId: "test",
    namespace: "counter",
    ownerType: "thread" as const,
    ownerId: "t",
    version: 1,
    revision: 1,
    data: { count: 2 },
  };
  const access = new PluginStateAccess(
    [definition],
    { type: "thread", id: "t" },
    [old],
  );
  expect(access.get(definition)).toEqual({ count: 3 });
  access.update(definition, { count: 4 });
  expect(access.snapshots()[0]).toMatchObject({
    version: 2,
    data: { count: 4 },
  });
  expect(old.data).toEqual({ count: 2 });
  expect(Object.isFrozen(access.get(definition))).toBe(true);
});
it("keeps agent-owned state outside thread checkpoints with compare-and-set", async () => {
  const backend = createMemoryBackend();
  const state = {
    pluginId: "test",
    namespace: "counter",
    ownerType: "agent" as const,
    ownerId: "assistant",
    version: 1,
    revision: 1,
    data: { count: 1 },
  };
  await backend.ownedState.compareAndSet(state, 0);
  await expect(
    backend.ownedState.compareAndSet({ ...state, data: { count: 2 } }, 0),
  ).rejects.toMatchObject({ code: "CommitConflict" });
  expect(await backend.ownedState.get(state)).toEqual(state);
  await backend.close();
});
it("offers explicit CAS access to agent-owned namespaces through the plugin state API", async () => {
  const backend = createMemoryBackend(),
    definition = definePluginState({
      pluginId: "test",
      namespace: "owned",
      version: 1,
      schema: counterSchema,
      initial: { count: 0 },
    });
  const access = new PluginStateAccess(
    [definition],
    { type: "thread", id: "t" },
    [],
    undefined,
    undefined,
    backend.ownedState,
  );
  const owned = access.owned({ type: "agent", id: "assistant" });
  const first = await owned.read(definition);
  expect(first).toMatchObject({ value: { count: 0 }, revision: 0 });
  await owned.update(definition, first.revision, { count: 1 });
  expect(await owned.read(definition)).toMatchObject({
    value: { count: 1 },
    revision: 1,
  });
  expect(access.snapshots()).toEqual([]);
  await backend.close();
});

it("reads a stored null at its owned-state revision", async () => {
  const backend = createMemoryBackend();
  const definition = definePluginState({
    pluginId: "test", namespace: "setting", version: 1, schema: z.string().nullable(), initial: "enabled",
  });
  const access = new PluginStateAccess(
    [definition], { type: "thread", id: "t" }, [], undefined, undefined, backend.ownedState,
  );
  const owned = access.owned({ type: "session", id: "s" });
  await owned.update(definition, 0, null);
  expect(await owned.read(definition)).toMatchObject({ value: null, revision: 1 });
});

it("rejects an initial value that does not match the schema when the state is defined", () => {
  expect(() =>
    definePluginState({
      pluginId: "test", namespace: "counter", version: 1, schema: counterSchema,
      initial: { count: "zero" } as never,
    }),
  ).toThrow(expect.objectContaining(invalidState("counter")));
});

it("rejects an update with the wrong shape and keeps the stored value", async () => {
  const backend = createMemoryBackend();
  const definition = definePluginState({
    pluginId: "test", namespace: "counter", version: 1, schema: counterSchema, initial: { count: 0 },
  });
  const access = new PluginStateAccess(
    [definition], { type: "thread", id: "t" }, [], undefined, undefined, backend.ownedState,
  );
  access.update(definition, { count: 1 });
  expect(() => access.update(definition, { count: "two" } as never)).toThrow(
    expect.objectContaining(invalidState("counter")),
  );
  expect(() => access.update(definition, () => ({ count: Number.NaN }))).toThrow(
    expect.objectContaining(invalidState("counter")),
  );
  expect(access.get(definition)).toEqual({ count: 1 });
  const owned = access.owned({ type: "agent", id: "assistant" });
  await owned.update(definition, 0, { count: 5 });
  await expect(owned.update(definition, 1, { count: "six" } as never)).rejects.toMatchObject(invalidState("counter"));
  expect(await owned.read(definition)).toMatchObject({ value: { count: 5 }, revision: 1 });
  await backend.close();
});

it("stores the schema output, so a default key appears after an update that omitted it", async () => {
  const backend = createMemoryBackend();
  const definition = definePluginState({
    pluginId: "test", namespace: "labelled", version: 1, schema: labelledSchema, initial: { count: 0 },
  });
  const access = new PluginStateAccess(
    [definition], { type: "thread", id: "t" }, [], undefined, undefined, backend.ownedState,
  );
  expect(access.get(definition)).toEqual({ count: 0, label: "none" });
  access.update(definition, { count: 2 });
  expect(access.get(definition)).toEqual({ count: 2, label: "none" });
  expect(access.snapshots()[0]!.data).toEqual({ count: 2, label: "none" });
  const owned = access.owned({ type: "agent", id: "assistant" });
  expect(await owned.update(definition, 0, { count: 3 })).toMatchObject({ value: { count: 3, label: "none" } });
  expect((await backend.ownedState.get({ ownerType: "agent", ownerId: "assistant", pluginId: "test", namespace: "labelled" }))!.data)
    .toEqual({ count: 3, label: "none" });
  await backend.close();
});

it("parses what migrate returns before storing it", async () => {
  const backend = createMemoryBackend();
  const old = { pluginId: "test", namespace: "labelled", ownerType: "thread" as const, ownerId: "t", version: 1, revision: 1, data: 7 };
  const definition = definePluginState({
    pluginId: "test", namespace: "labelled", version: 2, schema: labelledSchema, initial: { count: 0 },
    migrate: (value) => ({ count: value as number }),
  });
  const access = new PluginStateAccess(
    [definition], { type: "thread", id: "t" }, [old], undefined, undefined, backend.ownedState,
  );
  expect(access.get(definition)).toEqual({ count: 7, label: "none" });
  expect(access.snapshots()[0]).toMatchObject({ version: 2, data: { count: 7, label: "none" } });
  await backend.ownedState.compareAndSet({ ...old, ownerType: "agent", ownerId: "assistant" }, 0);
  expect(await access.owned({ type: "agent", id: "assistant" }).read(definition)).toMatchObject({
    value: { count: 7, label: "none" },
  });
  const broken = definePluginState({
    pluginId: "test", namespace: "labelled", version: 2, schema: labelledSchema, initial: { count: 0 },
    migrate: () => ({ count: "seven" }) as never,
  });
  expect(() => new PluginStateAccess([broken], { type: "thread", id: "t" }, [old]).get(broken))
    .toThrow(expect.objectContaining(invalidState("labelled")));
  await backend.close();
});

it("parses what the fork function returns before storing it in the forked thread", async () => {
  const backend = createMemoryBackend();
  const source = await new ThreadService(backend).create({}, {
    pluginStates: [{
      pluginId: "test", namespace: "labelled", ownerType: "thread", ownerId: "source",
      version: 1, revision: 1, data: { count: 5, label: "source" },
    }]
  });
  const definition = definePluginState({
    pluginId: "test", namespace: "labelled", version: 1, schema: labelledSchema, initial: { count: 0 },
    fork: (value) => ({ count: value.count * 2 }),
  });
  const fork = await new ForkService(backend, [definition]).fork(source.id, {});
  const checkpoint = (await backend.checkpoints.get(fork.currentCheckpointId))!;
  expect(checkpoint.state.pluginStates[0]!.data).toEqual({ count: 10, label: "none" });
  const broken = definePluginState({
    pluginId: "test", namespace: "labelled", version: 1, schema: labelledSchema, initial: { count: 0 },
    fork: () => ({ count: "many" }) as never,
  });
  await expect(new ForkService(backend, [broken]).fork(source.id, {})).rejects.toMatchObject(invalidState("labelled"));
  await backend.close();
});

it("fails to read state stored by an earlier shape of the same version", async () => {
  const memory = createMemoryBackend();
  // Both hosts share the backend; each one closes the backend it registered when it is disposed.
  const backend = { ...memory, close: async () => { } };
  const writer: Plugin = {
    id: "notes", setup(beavory) {
      const notes = beavory.state.define({ namespace: "notes", version: 1, schema: counterSchema, initial: { count: 0 } });
      beavory.hook("turn.start", (_event, context) => context.state.update(notes, { count: 1 }));
    }
  };
  let failure: unknown;
  const reader: Plugin = {
    id: "notes", setup(beavory) {
      const notes = beavory.state.define({ namespace: "notes", version: 1, schema: z.object({ title: z.string() }), initial: { title: "" } });
      beavory.hook("turn.start", (_event, context) => {
        try { context.state.get(notes); } catch (error) { failure = error; }
      });
    }
  };
  const first = await openHarness(backend, writer);
  const thread = await first.createThread();
  try {
    await ask(first, thread.id);
    expect((await first.checkpoint(thread.id)).state.pluginStates).toMatchObject([{ namespace: "notes", version: 1, data: { count: 1 } }]);
  } finally { await first.dispose(); }
  const second = await openHarness(backend, reader);
  try { await ask(second, thread.id); } finally { await second.dispose(); }
  expect(failure).toMatchObject(invalidState("notes"));
  await memory.close();
});
const openHarness = (backend: StorageBackend, plugin: Plugin) =>
  MockRuntime.create({ backend, plugins: [plugin], modelScripts: [{ text: "answer" }] });
const ask = (harness: MockRuntime, threadId: string) =>
  harness.collect(harness.admit({
    kind: "input", threadId, model: harness.provider.ref,
    input: [MessageCodec.encode(new HumanMessage("question"))],
  }));

it("rejects at define a schema that is not a Zod schema", () => {
  for (const schema of [undefined, {}, { safeParse: () => ({ success: true }) }])
    expect(() =>
      definePluginState({ pluginId: "test", namespace: "plain", version: 1, schema: schema as never, initial: {} as never }),
    ).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});

it("rejects at define a schema whose output does not parse again as its input", () => {
  expect(() =>
    definePluginState({
      pluginId: "test", namespace: "tags", version: 1,
      schema: z.string().transform((value) => value.split(",")), initial: "a,b",
    }),
  ).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  const trimmed = definePluginState({
    pluginId: "test", namespace: "name", version: 1, schema: z.string().trim(), initial: "  ada ",
  });
  const access = new PluginStateAccess([trimmed], { type: "thread", id: "t" });
  expect(access.get(trimmed)).toBe("ada");
  access.update(trimmed, " grace ");
  expect(access.get(trimmed)).toBe("grace");
});

it("migrates the source value before the fork function and stores its result at the current version", async () => {
  const backend = createMemoryBackend();
  const source = await new ThreadService(backend).create({}, {
    pluginStates: [{
      pluginId: "test", namespace: "labelled", ownerType: "thread", ownerId: "source",
      version: 1, revision: 1, data: 4,
    }]
  });
  let received: unknown;
  const definition = definePluginState({
    pluginId: "test", namespace: "labelled", version: 2, schema: labelledSchema, initial: { count: 0 },
    migrate: (value) => ({ count: value as number, label: "migrated" }),
    fork: (value) => {
      received = value;
      return { count: value.count + 1 };
    },
  });
  const fork = await new ForkService(backend, [definition]).fork(source.id, {});
  const checkpoint = (await backend.checkpoints.get(fork.currentCheckpointId))!;
  expect(received).toEqual({ count: 4, label: "migrated" });
  expect(checkpoint.state.pluginStates[0]).toMatchObject({ version: 2, revision: 0, data: { count: 5, label: "none" } });
  await backend.close();
});
