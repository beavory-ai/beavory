import { fail, MemoryStorage } from "@beavory/core";
import { INVALID_CONFIGURATION } from "./errors.js";
import { MemoryGraphStore } from "./memory-store.js";
import type { GraphStore } from "./store.js";

/** Where `Beavory` of `@beavory/server` hands its storage down, as core's STORAGE. */
export const STORAGE = Symbol.for("beavory.storage");

/** Where a graph stores its runs. A database package's storage has it, and so may your own. */
export interface GraphStorage {
  /** Opens the part once and gives it to all who ask. */
  graph(): Promise<GraphStore>;
}

/** Core's MemoryStorage knows no graphs, so their part of it is kept here. */
const memoryStores = new WeakMap<MemoryStorage, MemoryGraphStore>();
function requireGraph(storage: GraphStorage | MemoryStorage): GraphStorage {
  if (storage instanceof MemoryStorage) {
    let store = memoryStores.get(storage);
    if (!store) memoryStores.set(storage, store = new MemoryGraphStore());
    return { graph: async () => store };
  }
  if (!storage || typeof storage.graph !== "function") fail(INVALID_CONFIGURATION, "storage must have a graph() method, as MemoryStorage and the database packages' storages do");
  return storage;
}

/** A graph's storage: its own, else the one that was handed down, else none. */
export class StorageChoice {
  #storage?: GraphStorage | MemoryStorage;
  /** Opened at its first call; undefined while the graph stores nothing. */
  store?: GraphStore;
  readonly #own: boolean;
  #given = false;
  #used = false;
  constructor(own: GraphStorage | MemoryStorage | undefined) {
    this.#own = own !== undefined;
    if (this.#own) this.#set(own!);
  }
  /** `given`: the developer named it, so it must not be dropped in silence. */
  use(storage: GraphStorage | MemoryStorage, given: boolean): void {
    if (this.#own || storage === this.#storage) return;
    if (this.#used || this.#given) {
      if (!given) return;
      fail(INVALID_CONFIGURATION, this.#given ? "The graph already uses the storage of another Beavory"
        : "The graph already stored runs in the memory of another Beavory; give the graph `storage` itself");
    }
    this.#set(storage);
    this.#given = given;
  }
  #set(storage: GraphStorage | MemoryStorage): void {
    const part = requireGraph(storage);
    let opened: Promise<GraphStore> | undefined;
    const open = async () => {
      const store = await part.graph();
      // It would fail only at its first heartbeat, minutes into the run.
      if (typeof store?.renew !== "function") fail(INVALID_CONFIGURATION, "The graph() part of a storage must be a GraphStore with renew");
      return store;
    };
    this.#storage = storage;
    this.store = new Proxy({} as GraphStore, {
      get: (_store, method) => async (...args: unknown[]) => {
        this.#used = true;
        opened ??= open().catch((error) => { opened = undefined; throw error; });
        const store = await opened;
        return Reflect.apply(Reflect.get(store, method) as (...args: unknown[]) => unknown, store, args);
      },
    });
  }
}
