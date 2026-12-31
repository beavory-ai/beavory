import { randomUUID } from "node:crypto";
import { vectorStoreConformance } from "@beavory/rag/testing/vector-store-conformance";
import { LibsqlVectorStore } from "../src/vector.js";
import { createTestDatabase } from "./database-fixture.js";

vectorStoreConformance("libsql vector store", async ({ embedding }) =>
  new LibsqlVectorStore({ database: createTestDatabase(":memory:"), embedding, collection: randomUUID() }), { maxDimensions: 65536 });
