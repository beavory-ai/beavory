---
title: Store chunks
description: "Save chunks with typed metadata, update them and delete them."
---

# Store chunks

A vector store keeps your chunks and finds the ones closest to a question. Beavory has stores for libSQL, PostgreSQL and MongoDB.

## Insert chunks

A vector store embeds chunks when you insert them and saves each one with its vector. `LibsqlVectorStore` keeps them in a libSQL (SQLite) file you open:

```ts
import { LibsqlVectorStore } from "@beavory/libsql/vector";
import { OpenAIEmbedding } from "@beavory/openai";
import Database from "libsql";

const embedding = new OpenAIEmbedding({ apiKey: process.env.OPENAI_API_KEY, model: "text-embedding-3-small" });
const database = new Database("./vectors.db");
const store = new LibsqlVectorStore({ database, collection: "handbook", embedding });

const ids = await store.insert(chunks); // one new record ID per chunk, in order
console.log(await store.info());
// { collection: "handbook", model: { providerId: "openai", modelId: "text-embedding-3-small" }, dimensions: 1536 }
```

- **One request, one transaction.** `insert()` calls the embedding model once for the whole list, then saves every chunk in one atomic write. If the model call or the write fails, nothing is saved. An empty list makes no model call.
- **IDs.** It returns the new record IDs in input order. You do not need to keep them: `list()` and `get()` find records again after a restart.
- **No updates.** Inserting the same chunk again adds a second record. See [Update and delete chunks](#update-and-delete-chunks).
- **Collections.** `collection` (default `"default"`) separates sets of chunks in one database. Search only looks in the store's own collection.
- **The model is fixed per collection.** The first time a collection is used, it saves the embedding model's `ref`, and the first insert fixes the vector length. Using the collection later with another model fails on the first call with `InvalidConfiguration` ("Existing collection has a different embedding model"), so you never compare vectors from two models. To change models, use a new collection and insert again.
- **You own the connection.** `store.close()` does not close the database. Close it yourself after the store. Calling `close()` again does nothing; any other call on a closed store fails with `Disposed`.

### Type and validate metadata

Pass a zod schema as `metadataSchema` to type a store's metadata and check it on every insert:

```ts
import { LibsqlVectorStore } from "@beavory/libsql/vector";
import { OpenAIEmbedding } from "@beavory/openai";
import Database from "libsql";
import { z } from "zod";

const embedding = new OpenAIEmbedding({ apiKey: process.env.OPENAI_API_KEY, model: "text-embedding-3-small" });
const handbook = new LibsqlVectorStore({
  database: new Database("./vectors.db"),
  collection: "typed-handbook",
  embedding,
  metadataSchema: z.object({ project: z.string(), year: z.string().transform(Number) }),
});

await handbook.insert([{ text: "Run pnpm dev.", format: "text", metadata: { project: "handbook", year: "2026" } }]);
const page = await handbook.list({ filter: { metadata: { year: 2026 } } });
const year: number = page.items[0]!.content.metadata.year;
```

- **Types.** The store's metadata type is the schema's output, and `insert()` takes the schema's input. Here `insert()` takes `year` as a string and every read returns a number. Filters accept the output's scalar keys with their value types. Without `metadataSchema` both types are `JsonObject`.
- **Checked before anything is saved.** `insert()` parses each content's metadata before it calls the embedding model. If one fails, nothing is saved and it throws `InvalidData` with `details: { target: "metadata", index, issues }`. `index` is the content's position in the list, and `issues` lists paths and expectations without the values, such as `["year: expected string"]`.
- **The output is stored.** The store saves what the schema returns, so `get()`, `list()` and search return it and filters match it. Records already in the collection are not checked again.
- **Metadata types must be JSON objects.** Write your own metadata type as a `type` alias or infer it from a zod schema with `z.output`. An `interface` does not compile as `VectorStore<Metadata>`, because an interface has no index signature and so is not a `JsonObject`.

### Update and delete chunks

Records are never updated in place. To replace a document's chunks, delete them by a metadata value you set when you read it, then insert the new ones:

```ts
import type { Chunk, VectorStore } from "@beavory/rag";

export async function replaceDocument(store: VectorStore, documentId: string, chunks: Chunk[]): Promise<void> {
  await store.delete({ filter: { metadata: { documentId } } });
  await store.insert(chunks);
}
```

`delete()` takes `{ ids }` or `{ filter }` and returns how many records it removed. The delete and the insert are two operations: a search between them does not find the document. `get(id)` returns one record or `null`.

### List records

`list()` returns one page of records with their vectors, oldest first, as `{ items, nextCursor }`. Pass `nextCursor` back as `cursor` to get the next page; it is `null` on the last page:

```ts
import type { VectorRecord, VectorStore } from "@beavory/rag";

const PAGE_SIZE = 100;

export async function listProject(store: VectorStore, project: string): Promise<VectorRecord[]> {
  const records: VectorRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list({ filter: { metadata: { project } }, limit: PAGE_SIZE, cursor });
    records.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return records;
}
```

The cursor is an opaque string: keep it as you got it, and use it only with the store and filter that returned it.

- **Page size.** The built-in stores return 50 records per page by default and at most 200. A `limit` outside 1 to 200 fails with `InvalidConfiguration`.
- **Stable under writes.** A cursor marks the last record it returned, not a position. Records inserted or deleted between pages do not make a later page skip or repeat a record, and new records appear on later pages.
- **Bad cursors.** A cursor that is not a `nextCursor` from the same collection fails with `InvalidData`.
