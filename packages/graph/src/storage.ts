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

const KEEP = () => { };

/** A graph's storage: its own, else the one that was handed down, else none. */
export class StorageChoice {
  #storage?: GraphStorage | MemoryStorage;
  #part?: GraphStorage;
  #opened?: Promise<GraphStore>;
  readonly #own: boolean;
  #given = false;
  readonly #lazy = new Proxy({} as GraphStore, {
    // Nothing to wait for, so that an async function can return it.
    get: (_store, method) => method === "then" ? undefined : async (...args: unknown[]) => {
      const store = await this.open();
      return Reflect.apply(Reflect.get(store, method) as (...args: unknown[]) => unknown, store, args);
    },
  });
  constructor(own: GraphStorage | MemoryStorage | undefined) {
    this.#own = own !== undefined;
    if (this.#own) this.#set(own!);
  }
  /** Opened at its first call; undefined while the graph stores nothing. */
  get store(): GraphStore | undefined {
    return this.#part && this.#lazy;
  }
  /** Its runs end with the process. */
  get memory(): boolean {
    return this.#storage instanceof MemoryStorage;
  }
  /**
   * Checks a storage that is handed down and returns the step that takes it, so that a Beavory can check all it registers first. `given`: the
   * developer named it, so it must not be dropped in silence.
   */
  use(storage: GraphStorage | MemoryStorage, given: boolean): () => void {
    if (this.#own || storage === this.#storage) return KEEP;
    if (this.#opened || this.#given) {
      if (!given) return KEEP;
      fail(INVALID_CONFIGURATION, this.#given ? "The graph already uses the storage of another Beavory"
        : "The graph already stored runs in the memory of another Beavory; give the graph `storage` itself");
    }
    requireGraph(storage);
    return () => {
      this.#set(storage);
      this.#given = given;
    };
  }
  #set(storage: GraphStorage | MemoryStorage): void {
    this.#part = requireGraph(storage);
    this.#storage = storage;
  }
  open(): Promise<GraphStore> {
    return this.#opened ??= (async () => {
      const store = await this.#part!.graph();
      // It would fail only at its first heartbeat, minutes into the run.
      if (typeof store?.renew !== "function") fail(INVALID_CONFIGURATION, "The graph() part of a storage must be a GraphStore with renew");
      return store;
    })().catch((error) => { this.#opened = undefined; throw error; });
  }
}
