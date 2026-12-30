import { MemoryStorage } from "@beavory/core";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { END, Graph, append, last, type GraphStorage } from "../src/index.js";
import { MemoryGraphStore } from "../src/memory-store.js";
import { STORAGE } from "../src/storage.js";

const linear = (storage?: GraphStorage | MemoryStorage) => new Graph({ id: "linear", state: { log: append(z.string()), fail: last(z.boolean().default(false)) }, storage })
  .node("a", ({ fail }) => { if (fail) throw new Error("down"); return { log: "a" }; }).start("a").edge("a", END);
const invalid = (message: RegExp) => expect.objectContaining({ code: "InvalidConfiguration", message: expect.stringMatching(message) });

it("stores a run in the graph's storage, and nothing without one", async () => {
  const store = new MemoryGraphStore(), graph = linear({ graph: async () => store });
  await expect(graph.run({}, { runId: "r1" })).resolves.toMatchObject({ status: "completed", runId: "r1" });
  expect(await store.get("linear", "r1")).toMatchObject({ status: "completed" });
  await expect(linear().run({})).resolves.toMatchObject({ status: "completed" });
  await expect(linear().run({}, { runId: "r1" })).rejects.toEqual(invalid(/storage/));
  await expect(linear().run({ recover: { runId: "r1" } })).rejects.toEqual(invalid(/storage/));
});

it("graphs with one MemoryStorage share its runs", async () => {
  const storage = new MemoryStorage();
  await linear(storage).run({ fail: true }, { runId: "r1" });
  await expect(linear(storage).run({}, { runId: "r1" })).rejects.toMatchObject({ code: "GraphRunConflict" });
  await expect(linear(new MemoryStorage()).run({}, { runId: "r1" })).resolves.toMatchObject({ status: "completed" });
});

it("opens the storage once, at the first stored call, and again after it failed", async () => {
  const open = vi.fn<GraphStorage["graph"]>().mockRejectedValueOnce(new Error("no connection")).mockResolvedValue(new MemoryGraphStore()), graph = linear({ graph: open });
  expect(open).not.toHaveBeenCalled();
  await expect(graph.run({})).rejects.toThrow("no connection");
  await Promise.all([graph.run({}), graph.run({})]);
  expect(open).toHaveBeenCalledTimes(2);
});

it("refuses a storage without a graph part", () => {
  for (const storage of [{}, { state: async () => ({}) }, null, new MemoryGraphStore()])
    expect(() => linear(storage as never)).toThrow(invalid(/graph\(\)/));
});

it("refuses a store without renew before the run starts", async () => {
  const { renew: _renew, ...old } = { renew: 1, create: vi.fn(), get: vi.fn() };
  await expect(linear({ graph: async () => old as never }).run({})).rejects.toEqual(invalid(/renew/));
  expect(old.create).not.toHaveBeenCalled();
});

it("takes the storage of its Beavory unless it has its own", async () => {
  const [own, handed, other, implicit] = Array.from({ length: 4 }, () => new MemoryGraphStore()) as [MemoryGraphStore, MemoryGraphStore, MemoryGraphStore, MemoryGraphStore];
  const [handedStorage, otherStorage] = [{ graph: async () => handed }, { graph: async () => other }];
  const withOwn = linear({ graph: async () => own }), without = linear(), early = linear();
  withOwn[STORAGE].use(handedStorage, true)();
  without[STORAGE].use({ graph: async () => implicit }, false)();
  without[STORAGE].use(handedStorage, true)();
  without[STORAGE].use(handedStorage, true)();
  expect(() => without[STORAGE].use(otherStorage, true)).toThrow(invalid(/another Beavory/));
  without[STORAGE].use(otherStorage, false)();
  for (const graph of [withOwn, without]) await graph.run({}, { runId: "r" });
  expect(await Promise.all([own, handed, other, implicit].map(async (store) => (await store.list({ graphId: "linear" })).items.length))).toEqual([1, 1, 0, 0]);
  // What it stored in memory must not disappear from view.
  early[STORAGE].use({ graph: async () => implicit }, false)();
  await early.run({});
  expect(() => early[STORAGE].use(handedStorage, true)).toThrow(invalid(/memory/));
});

it("gives a store that can be returned from an async function", async () => {
  const graph = new Graph({ id: "g", state: {}, storage: new MemoryStorage() }), store = graph[STORAGE].store!;
  expect(await (async () => store)()).toBe(store);
});
