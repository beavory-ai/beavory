import { MemoryEvalStore } from "../src/index.js";
import { evalStoreConformance } from "../src/testing/index.js";

evalStoreConformance("MemoryEvalStore", async () => new MemoryEvalStore());
