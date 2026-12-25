import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { afterEach, describe } from "vitest";
import type { VectorStore } from "@beavory/rag";
import { vectorStoreConformance } from "@beavory/rag/testing/vector-store-conformance";
import { MongoDBVectorStore } from "../src/vector.js";
import { whenSearchReady } from "./search.js";

// Vector search needs a MongoDB Search deployment (mongot), like the search cases in vector-live.test.ts.
const uri = process.env.BEAVORY_TEST_MONGODB_SEARCH_URL;
const LIST_LIMIT = 200;
const MAX_TOP_K = 1000;
const resources: { client: MongoClient; databaseName: string }[] = [];

afterEach(async () => {
  for (const { client, databaseName } of resources.splice(0)) {
    try {
      if (!/^beavory_test_[a-f0-9]{32}$/.test(databaseName)) throw Error("Unsafe test database cleanup");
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
  await whenSearchReady(async () => (await store.search("settle", { topK: MAX_TOP_K })).length === await listed(store), (settled) => settled);
}

describe.skipIf(!uri)("MongoDB vector store conformance (requires BEAVORY_TEST_MONGODB_SEARCH_URL)", () => {
  vectorStoreConformance("mongodb vector store", async ({ embedding }) => {
    const client = new MongoClient(uri!, { serverSelectionTimeoutMS: 5000 });
    const databaseName = "beavory_test_" + randomUUID().replaceAll("-", "");
    resources.push({ client, databaseName });
    await client.connect();
    return new MongoDBVectorStore({ database: client.db(databaseName), embedding, collection: randomUUID() });
  }, { settle, maxDimensions: 8192 });
});
