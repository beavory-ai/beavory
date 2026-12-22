import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { MongoClient } from "mongodb";
import { afterEach, describe } from "vitest";
import type { VectorStore } from "@tessar/rag";
import { vectorStoreConformance } from "@tessar/rag/testing/vector-store-conformance";
import { MongoDBVectorStore } from "../src/vector.js";

// Vector search needs a MongoDB Search deployment (mongot), like the search cases in vector-live.test.ts.
const uri = process.env.TESSAR_TEST_MONGODB_SEARCH_URL;
const SETTLE_INTERVAL_MS = 500;
const SETTLE_TIMEOUT_MS = 60000;
const LIST_LIMIT = 200;
const MAX_TOP_K = 1000;
const resources: { client: MongoClient; databaseName: string }[] = [];

afterEach(async () => {
  for (const { client, databaseName } of resources.splice(0)) {
    try {
      if (!/^tessar_test_[a-f0-9]{32}$/.test(databaseName)) throw Error("Unsafe test database cleanup");
      await client.db(databaseName).dropDatabase();
    } finally {
      await client.close();
    }
  }
});

async function listed(store: VectorStore): Promise<number> {
  let count = 0;
  let cursor: string | undefined;
  do {
    const page = await store.list({ limit: LIST_LIMIT, ...(cursor === undefined ? {} : { cursor }) });
    count += page.items.length;
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return count;
}

/** Search indexes update asynchronously: wait until search is queryable and returns every listed record. */
async function settle(store: VectorStore): Promise<void> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  for (;;) {
    try {
      if ((await store.search("settle", { topK: MAX_TOP_K })).length === await listed(store)) return;
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "InvalidState")) throw error;
    }
    if (Date.now() >= deadline) throw Error("MongoDB Search did not return every listed record within 60 seconds");
    await delay(SETTLE_INTERVAL_MS);
  }
}

describe.skipIf(!uri)("MongoDB vector store conformance (requires TESSAR_TEST_MONGODB_SEARCH_URL)", () => {
  vectorStoreConformance("mongodb vector store", async ({ embedding }) => {
    const client = new MongoClient(uri!, { serverSelectionTimeoutMS: 5000 });
    const databaseName = "tessar_test_" + randomUUID().replaceAll("-", "");
    resources.push({ client, databaseName });
    await client.connect();
    return new MongoDBVectorStore({ database: client.db(databaseName), embedding, collection: randomUUID() });
  }, { settle, maxDimensions: 8192 });
});
