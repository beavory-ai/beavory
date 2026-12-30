import { fail } from "../errors.js";
import type { Clock } from "../helpers/json.js";
import { createMemoryBackend } from "./memory-backend.js";
import type { StorageBackend } from "./storage-ports.js";

/**
 * What `Beavory` of `@beavory/server` finds on a Controller, a Graph and an Evals to hand its storage down. A shared
 * symbol instead of an export, as TRIAL is.
 */
export const STORAGE = Symbol.for("beavory.storage");

/** Where a Controller stores Sessions, Threads and what its Agent did. A database package's storage has it, and so may your own. */
export interface AgentStorage {
  /** Opens the part once and gives it to all who ask. */
  state(): Promise<StorageBackend>;
}
/** Keeps everything in this process, for trying and for tests: Controllers, graphs and evals that get the same one share it. */
export class MemoryStorage implements AgentStorage {
  readonly #backend: StorageBackend;
  constructor(options: { clock?: Clock } = {}) {
    this.#backend = createMemoryBackend(options);
  }
  async state(): Promise<StorageBackend> {
    return this.#backend;
  }
}

const KEEP = () => { };
/** The storage of a Controller: its own, else the one that was handed down, else memory. */
export class StorageChoice {
  #storage?: AgentStorage;
  readonly #own: boolean;
  #given = false;
  #opened = false;
  constructor(own: AgentStorage | undefined) {
    this.#own = own !== undefined;
    if (this.#own) this.#storage = requireState(own!);
  }
  /**
   * Checks a storage that is handed down and returns the step that takes it, so that a Beavory can check all it registers first. `given`: the
   * developer named it, so it must not be dropped in silence.
   */
  use(storage: AgentStorage, given: boolean): () => void {
    if (this.#own || storage === this.#storage) return KEEP;
    if (this.#opened || this.#given) {
      if (!given) return KEEP;
      fail("InvalidConfiguration", this.#given ? "The Controller already uses the storage of another Beavory"
        : "The Controller was initialized before it got a storage and keeps its state in memory; give it `storage` itself, or let Beavory initialize it");
    }
    requireState(storage);
    return () => {
      this.#storage = storage;
      this.#given = given;
    };
  }
  async open(): Promise<StorageBackend> {
    this.#opened = true;
    const backend = await (this.#storage ??= new MemoryStorage()).state();
    if (typeof backend?.commits?.commit !== "function") fail("InvalidConfiguration", "The state() part of a storage must be a StorageBackend");
    return backend;
  }
}
function requireState(storage: AgentStorage): AgentStorage {
  if (!storage || typeof storage.state !== "function") fail("InvalidConfiguration", "storage must have a state() method, as MemoryStorage and the database packages' storages do");
  return storage;
}
