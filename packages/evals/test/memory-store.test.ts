import { MemoryEvalStore } from "../src/memory-store.js";
import { evalStoreConformance } from "../src/testing/index.js";

evalStoreConformance("MemoryEvalStore", async () => new MemoryEvalStore());
