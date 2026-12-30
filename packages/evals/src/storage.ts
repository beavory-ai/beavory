import { fail, MemoryStorage } from "@beavory/core";
import { INVALID_CONFIGURATION } from "./errors.js";
import { MemoryEvalStore } from "./memory-store.js";
import type { EvalStore } from "./store.js";

/** Where `Beavory` of `@beavory/server` hands its storage down, as core's STORAGE. */
export const STORAGE = Symbol.for("beavory.storage");

/** Where datasets, experiments and scores are kept. A database package's storage has it, and so may your own. */
export interface EvalStorage {
  /** Opens the part once and gives it to all who ask. */
  evals(): Promise<EvalStore>;
}

/** Core's MemoryStorage knows no evals, so their part of it is kept here. */
const memoryStores = new WeakMap<MemoryStorage, MemoryEvalStore>();
function requireEvals(storage: EvalStorage | MemoryStorage): EvalStorage {
  if (storage instanceof MemoryStorage) {
    let store = memoryStores.get(storage);
    if (!store) memoryStores.set(storage, store = new MemoryEvalStore());
    return { evals: async () => store };
  }
  if (!storage || typeof storage.evals !== "function") fail(INVALID_CONFIGURATION, "storage must have an evals() method, as MemoryStorage and the database packages' storages do");
  return storage;
}

/** The storage of an Evals: its own, else the one that was handed down, else memory. */
export class StorageChoice {
  #storage?: EvalStorage | MemoryStorage;
  #part?: EvalStorage;
  #opened?: Promise<EvalStore>;
  readonly #own: boolean;
  #given = false;
  #used = false;
  /** Opened at its first call. */
  readonly store = new Proxy({} as EvalStore, {
    get: (_store, method) => async (...args: unknown[]) => {
      const store = await this.#open();
      return Reflect.apply(Reflect.get(store, method) as (...args: unknown[]) => unknown, store, args);
    },
  });
  constructor(own: EvalStorage | MemoryStorage | undefined) {
    this.#own = own !== undefined;
    if (this.#own) this.#set(own!);
  }
  /** `given`: the developer named it, so it must not be dropped in silence. */
  use(storage: EvalStorage | MemoryStorage, given: boolean): void {
    if (this.#own || storage === this.#storage) return;
    if (this.#used || this.#given) {
      if (!given) return;
      fail(INVALID_CONFIGURATION, this.#given ? "Evals already uses the storage of another Beavory"
        : "Evals was used before it got a storage and keeps its data in memory; give it `storage` itself");
    }
    this.#set(storage);
    this.#given = given;
  }
  #set(storage: EvalStorage | MemoryStorage): void {
    this.#part = requireEvals(storage);
    this.#storage = storage;
  }
  #open(): Promise<EvalStore> {
    this.#used = true;
    if (!this.#part) this.#set(new MemoryStorage());
    return this.#opened ??= this.#part!.evals().catch((error) => { this.#opened = undefined; throw error; });
  }
}
