import { errorInfo, fail } from "../errors.js";
import type { StorageBackend } from "./storage-ports.js";

/**
 * Attribute driver failures at the host boundary, preserving original errors. `close()` ends only this view: later calls
 * reject `Disposed`, and the backend, which others may share, stays open.
 */
export function guardStorage(backend: StorageBackend): StorageBackend {
  let closed = false;
  const failed = (error: unknown): never => {
    errorInfo(error, { source: "storage", backendId: backend.id });
    throw error;
  };
  const port = <T extends object>(target: T): T =>
    new Proxy({} as T, {
      set(_facade, key, value) {
        return Reflect.set(target, key, value);
      },
      get(_facade, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          if (closed) fail("Disposed", "Backend closed");
          try {
            return await Reflect.apply(value, target, args);
          } catch (error) {
            return failed(error);
          }
        };
      },
    });
  return {
    ...backend,
    records: port(backend.records),
    sessions: port(backend.sessions),
    ownedState: port(backend.ownedState),
    threads: port(backend.threads),
    checkpoints: port(backend.checkpoints),
    executions: port(backend.executions),
    ownership: port(backend.ownership),
    commits: port(backend.commits),
    close: async () => { closed = true; },
  };
}
