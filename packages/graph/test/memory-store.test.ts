import { graphStoreConformance } from "../src/testing/index.js";
import { MemoryGraphStore } from "../src/memory-store.js";

graphStoreConformance("memory graph store", async () => new MemoryGraphStore());
