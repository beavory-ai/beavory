import { Agent, MemoryStorage } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { expect, it, vi } from "vitest";
import { Evals, type EvalsOptions, type EvalStorage } from "../src/index.js";
import { MemoryEvalStore } from "../src/memory-store.js";
import { STORAGE } from "../src/storage.js";

const agent = new Agent({ id: "stored-support", model: new MockModel([]) }) as Agent<any, any, any>;
const evalsOf = (storage?: EvalsOptions["storage"]) => new Evals({ agents: [agent], storage });
const add = (evals: Evals<any>, id: string) => evals.datasets.create({ id, agentId: agent.id });
const invalid = (message: RegExp) => expect.objectContaining({ code: "InvalidConfiguration", message: expect.stringMatching(message) });

it("keeps datasets in its storage, or in memory of its own without one", async () => {
  const store = new MemoryEvalStore(), storage = new MemoryStorage();
  await add(evalsOf({ evals: async () => store }), "own");
  expect(await store.getDataset("own")).not.toBeNull();
  await add(evalsOf(storage), "shared");
  expect(await evalsOf(storage).datasets.get("shared")).not.toBeNull();
  const alone = evalsOf();
  await add(alone, "alone");
  expect(await alone.datasets.get("alone")).not.toBeNull();
  expect(await evalsOf().datasets.get("alone")).toBeNull();
});

it("opens the storage once, at the first call, and again after it failed", async () => {
  const open = vi.fn<EvalStorage["evals"]>().mockRejectedValueOnce(new Error("no connection")).mockResolvedValue(new MemoryEvalStore()), evals = evalsOf({ evals: open });
  expect(open).not.toHaveBeenCalled();
  await expect(evals.datasets.list()).rejects.toThrow("no connection");
  await Promise.all([evals.datasets.list(), evals.datasets.list()]);
  expect(open).toHaveBeenCalledTimes(2);
});

it("refuses a storage whose evals() gives no store", async () => {
  for (const part of [undefined, {}]) await expect(evalsOf({ evals: async () => part as never }).datasets.list()).rejects.toThrow(invalid(/EvalStore/));
});

it("gives a store that can be returned from an async function", async () => {
  const { store } = evalsOf()[STORAGE];
  expect(await (async () => store)()).toBe(store);
});

it("refuses a storage without an evals part", () => {
  for (const storage of [{}, { state: async () => ({}) }, null, new MemoryEvalStore()]) expect(() => evalsOf(storage as never)).toThrow(invalid(/evals\(\)/));
});

it("takes the storage of its Beavory unless it has its own", async () => {
  const stores: MemoryEvalStore[] = [], storageOf = (): EvalStorage => { const store = new MemoryEvalStore(); stores.push(store); return { evals: async () => store }; };
  const own = storageOf(), handed = storageOf(), other = storageOf(), implicit = storageOf();
  const withOwn = evalsOf(own), without = evalsOf(), early = evalsOf();
  withOwn[STORAGE].use(handed, true)();
  without[STORAGE].use(implicit, false)();
  without[STORAGE].use(handed, true)();
  without[STORAGE].use(handed, true)();
  expect(() => without[STORAGE].use(other, true)).toThrow(invalid(/another Beavory/));
  without[STORAGE].use(other, false)();
  await add(withOwn, "a");
  await add(without, "b");
  expect(await Promise.all(stores.map(async (store) => (await store.listDatasets()).items.map(({ id }) => id)))).toEqual([["a"], ["b"], [], []]);
  // What it keeps in memory must not disappear from view.
  await add(early, "c");
  expect(() => early[STORAGE].use(handed, true)).toThrow(invalid(/memory/));
  early[STORAGE].use(handed, false)();
  expect(await early.datasets.get("c")).not.toBeNull();
});
