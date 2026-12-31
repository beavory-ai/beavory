import { BeavoryError, type AgentStorage, type StorageBackend } from "@beavory/core";
import { createPostgresqlBackend } from "./backend.js";
import { openDatabase, type PostgresqlStorageOptions } from "./database.js";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const MODULE_NOT_FOUND = "ERR_MODULE_NOT_FOUND";

/** Runs `open` once for everyone who asks, and again after it failed. */
function once<T>(open: () => Promise<T>): () => Promise<T> {
  let opened: Promise<T> | undefined;
  return () => opened ??= open().catch((error) => { opened = undefined; throw error; });
}

/** Loads a part that needs an optional package. */
const load = <T>(part: Promise<T>, name: string): Promise<T> => part.catch((error) => {
  if (error?.code === MODULE_NOT_FOUND && String(error.message).includes(`'${name}'`))
    throw new BeavoryError(INVALID_CONFIGURATION, `This part of PostgresqlStorage needs the package ${name}: install it`, { cause: error });
  throw error;
});

/**
 * Everything Beavory stores in a PostgreSQL database, on your own pool: give the same one to `Beavory`, or to each Controller, Graph and
 * Evals. The tables of a part are created when something first uses it. Beavory never closes the connection.
 */
export class PostgresqlStorage implements AgentStorage {
  readonly #state: () => Promise<StorageBackend>;
  readonly #graph: () => Promise<import("@beavory/graph").GraphStore>;
  readonly #evals: () => Promise<import("@beavory/evals").EvalStore>;
  constructor(options: PostgresqlStorageOptions) {
    const own = { ...options };
    openDatabase(own);
    this.#state = once(() => createPostgresqlBackend(own));
    this.#graph = once(async () => (await load(import("./graph-store.js"), "@beavory/graph")).createPostgresqlGraphStore(own));
    this.#evals = once(async () => (await load(import("./eval-store.js"), "@beavory/evals")).createPostgresqlEvalStore(own));
  }
  /** Sessions, Threads and what Agents did. */
  state(): Promise<StorageBackend> {
    return this.#state();
  }
  /**
   * Graph runs. Needs the optional package `@beavory/graph`.
   * @ts-ignore Its types are only there when it is installed. */
  graph(): Promise<import("@beavory/graph").GraphStore> {
    return this.#graph();
  }
  /**
   * Datasets, experiments and scores. Needs the optional package `@beavory/evals`.
   * @ts-ignore Its types are only there when it is installed. */
  evals(): Promise<import("@beavory/evals").EvalStore> {
    return this.#evals();
  }
}
