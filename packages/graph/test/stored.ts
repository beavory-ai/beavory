import { StorageChoice, STORAGE } from "../src/storage.js";
import type { GraphStore } from "../src/index.js";

/** The graph with this store from now on, so a test can keep one graph and look into several stores. */
export function stored<G extends object>(graph: G, store: GraphStore): G {
  return Object.assign(graph, { [STORAGE]: new StorageChoice({ graph: async () => store }) });
}
