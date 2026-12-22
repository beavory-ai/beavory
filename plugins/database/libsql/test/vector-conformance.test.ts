import { randomUUID } from "node:crypto";
import { vectorStoreConformance } from "@tessar/rag/testing";
import { LibsqlVectorStore } from "../src/vector.js";
import { createTestDatabase } from "./database-fixture.js";

vectorStoreConformance("libsql vector store", async ({ embedding }) =>
  new LibsqlVectorStore({ database: createTestDatabase(":memory:"), embedding, collection: randomUUID() }));
