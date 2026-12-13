import { graphStoreConformance } from "../src/testing/index.js";
import { MemoryGraphStore } from "../src/index.js";

graphStoreConformance("memory graph store", async () => new MemoryGraphStore());
