---
title: Test RAG
description: "Test search and Agents without a network."
---

# Test RAG

Tests should not depend on an embedding API. A mock model gives you the same vectors every time.

## Test without a network

`MockEmbedding` from `@beavory/rag/testing` turns text into vectors without a network, so a test can run the real store on an in-memory database. Texts that share words get near vectors, and the same text always gets the same vector:

```ts
import { LibsqlVectorStore } from "@beavory/libsql/vector";
import { MockEmbedding } from "@beavory/rag/testing";
import Database from "libsql";

const database = new Database(":memory:");
const store = new LibsqlVectorStore({ database, embedding: new MockEmbedding() });
try {
  await store.insert([
    { text: "Reset the device by holding the power button.", format: "text", metadata: {} },
    { text: "Billing runs on the first day of the month.", format: "text", metadata: {} },
  ]);
  const [best] = await store.search("How do I reset the device?", { topK: 1 });
  console.log(best?.content.text); // "Reset the device by holding the power button."
} finally {
  await store.close();
  database.close();
}
```

`MockReranker` scores candidates by the query words they contain. See [Testing](../../reference/rag.md#testing) in the RAG reference.
