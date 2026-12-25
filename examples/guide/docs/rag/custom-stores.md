---
title: Other databases
description: "Move to another database, or write your own vector store."
---

# Other databases

The built-in stores share one interface, so you can change the database without changing your search code.

## Use another database

All three stores implement `VectorStore`, so the rest of your code does not change. Each takes a connection you own, and each accepts `metadataSchema` and pages `list()` the same way.

PostgreSQL needs the pgvector extension, which an administrator installs. Keyword search also needs `pg_search`; without it only `searchText()` fails:

```ts
import pg from "pg";
import { OpenAIEmbedding } from "@beavory/openai";
import { PostgresqlVectorStore } from "@beavory/postgresql/vector";

const embedding = new OpenAIEmbedding({ apiKey: process.env.OPENAI_API_KEY, model: "text-embedding-3-small" });
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const store = new PostgresqlVectorStore({ pool, embedding, collection: "handbook" });
```

MongoDB needs a replica set or a sharded deployment, and its vector and keyword search need a Search deployment (Atlas, or a self-managed `mongot`):

```ts
import { MongoClient } from "mongodb";
import { OpenAIEmbedding } from "@beavory/openai";
import { MongoDBVectorStore } from "@beavory/mongodb/vector";

const embedding = new OpenAIEmbedding({ apiKey: process.env.OPENAI_API_KEY, model: "text-embedding-3-small" });
const client = await new MongoClient(process.env.MONGODB_URL!).connect();
const store = new MongoDBVectorStore({ database: client.db("app"), embedding, collection: "handbook" });
```

| Store | Choose it when | Extra |
| --- | --- | --- |
| `LibsqlVectorStore` | One process, a local file, development | Keyword search with SQLite FTS5, built in |
| `PostgresqlVectorStore` | You already run PostgreSQL | `searchNative()`: keyword search with PostgreSQL's own `ts_rank`, no extension. Vector indexes hold up to 2000 dimensions. |
| `MongoDBVectorStore` | You already run MongoDB with Search | `searchNative()`: keyword search with `$text`, no Search deployment. Search indexes update shortly after a write, not at once. |

Beavory never installs database extensions or services. See the [PostgreSQL](../../../../plugins/database/postgresql/README.md#independent-vector-storage) and [MongoDB](../../../../plugins/database/mongodb/README.md#independent-vector-storage) READMEs for indexes and limits.

### Write your own vector store

For another database, implement the `VectorStore` interface from `@beavory/rag`; the [RAG reference](../../reference/rag.md#vectorstore) lists its methods and the limits every store applies. Then check it with `vectorStoreConformance` from `@beavory/rag/testing/vector-store-conformance` in a Vitest file. The suite gives your factory an embedding model, and each call must return a fresh, empty collection isolated from the others, here through a distinct collection name:

```ts
import { randomUUID } from "node:crypto";
import { vectorStoreConformance } from "@beavory/rag/testing/vector-store-conformance";
import { MyVectorStore } from "./my-vector-store.js";

vectorStoreConformance("my vector store", async ({ embedding }) => new MyVectorStore({ embedding, collection: randomUUID() }), {
  // Only if search sees new records later than list does.
  settle: async (store) => { await (store as MyVectorStore).refresh(); },
  // Only if the store has a largest vector length.
  maxDimensions: 4096,
});
```
