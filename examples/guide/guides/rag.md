---
title: Retrieve with RAG
description: Read documents, split them into chunks, embed and store them in libSQL, then search and rerank with @tessar/rag.
---

# Retrieve with RAG

Goal: turn documents into searchable chunks you can hand to an agent.

Prerequisites: Node.js 24.22.1 or newer and an embeddings endpoint. Nothing here needs an Agent, Controller or Session. Applications decide how retrieved chunks reach a model, usually through a [tool](../concepts/tools.md) or a `context.prepare` hook (see [Plugins and hooks](../concepts/plugins-and-hooks.md)).

## 1. Install

```sh
npm install @tessar/core @tessar/rag @tessar/openai @tessar/libsql libsql@0.5.29
```

## 2. Read content

`DocumentReader` loads a source and extracts text. Save as `ingest.ts`:

```ts
import { DocumentReader } from "@tessar/rag";

const reader = new DocumentReader();
const contents = await reader
  .load(
    { id: "read-notes", source: { text: "# Setup\n\nRun the application locally.", mimeType: "text/markdown" } },
    { metadata: { project: "handbook", revision: 1 } },
  )
  .result();

for (const content of contents) console.log(content.format, content.text, content.source);
```

`load()` starts the read and `result()` returns an array, even for one item. Other sources:

```ts
await reader.load({ source: { path: "./manual.pdf" } }).result();
await reader.load({ source: { url: "https://example.com/handbook.md" } }).result();
await reader.load({ source: { data: new TextEncoder().encode("plain text"), mimeType: "text/plain" } }).result();
```

Supported formats are plain text, Markdown, HTML, JSON, CSV, PDF text, DOCX and XLSX. Byte input needs a MIME type. Pass `{ maxBytes: 10 * 1024 * 1024 }` as the second argument to cap source size; without it, URL responses are capped at 100 MiB. A PDF with no extractable text rejects with `ExtractionUnavailable`; there is no OCR.

## 3. Split into chunks

```ts
import { DocumentSplitter } from "@tessar/rag";

const splitter = new DocumentSplitter({ strategy: "recursive", maxSize: 1000, overlap: 100 });
const chunks = splitter.chunk(contents);
```

`strategy` and `maxSize` are required. The strategies are `character`, `recursive`, `sentence` and `markdown`. `overlap` defaults to 0 and `unit` to `characters`. For token budgets set `unit: "tokens"` and pass `tokenizer: { count }` from your model's tokenizer. Chunks keep their source, a copy of the metadata, and a `position` with offsets into the original text.

## 4. Embed and store in libSQL

```ts
import Database from "libsql";
import { OpenAIEmbedding } from "@tessar/openai";
import { LibsqlVectorStore } from "@tessar/libsql/vector";

const embedding = new OpenAIEmbedding({
  apiKey: process.env.OPENAI_API_KEY,
  model: "text-embedding-3-small",
});

const database = new Database("./vectors.db");
try {
  const store = new LibsqlVectorStore({ database, collection: "handbook", embedding });
  try {
    await store.insert(chunks);
    console.log(await store.info()); // { collection, model, dimensions }
  } finally {
    await store.close();
  }
} finally {
  database.close();
}
```

The store embeds on insert and persists the chunk content with its vector. Each insert is atomic, and repeated inserts add new records. A collection remembers its embedding model, so reopening it with a different model or endpoint is rejected. Vector dimensions come from the first insert. Use `list`, `get` and `delete` (by IDs or filter) to manage records. `store.close()` does not close the database; you do.

## 5. Search

With the store open:

```ts
const results = await store.search("What does the handbook say about configuration?", {
  topK: 5,
  score_threshold: 0.7,
  filter: { metadata: { project: "handbook" } },
});
for (const result of results) console.log(result.score, result.content.text);
```

`topK` defaults to 5. `score_threshold` is optional and ranges from -1 to 1. `filter` matches source URI, page and top-level scalar metadata with AND, before `topK`. For keyword search use `store.searchBM25(query, { topK, filter })`. Scores from the two methods are on different scales, so do not add them; fusion is yours to implement.

## 6. Rerank (optional)

```ts
import { OpenAIReranker } from "@tessar/openai";

const reranker = new OpenAIReranker({
  endpoint: "https://openrouter.ai/api/v1/rerank",
  apiKey: process.env.OPENROUTER_API_KEY!,
  model: "cohere/rerank-4-pro",
});
const candidates = await store.search("How do I run locally?", { topK: 20 });
const ranked = await reranker.rerank("How do I run locally?", candidates, { topK: 5 });
```

The endpoint must implement the `model`, `query`, `documents`, `top_n` rerank protocol. Each result has the original candidate as `document` and the provider's `score`.

## Check it works

Run `node --env-file=.env ingest.ts`. `store.info()` prints your collection and embedding dimensions, and the search prints the chunk you inserted with a score near 1 for a close match.

## Other databases

PostgreSQL (`@tessar/postgresql/vector`, `PostgresqlVectorStore`) needs the pgvector extension installed by an administrator. MongoDB (`@tessar/mongodb/vector`, `MongoDBVectorStore`) needs a replica set, and its vector and BM25 search need a Search deployment. Both take an application-owned pool or database and the same `embedding`. See their READMEs for [PostgreSQL](../../../plugins/database/postgresql/README.md#independent-vector-storage) and [MongoDB](../../../plugins/database/mongodb/README.md#independent-vector-storage).

## Next steps

- [Persist conversations](storage.md) with the same libSQL backend.
- The [RAG package README](../../../packages/rag/README.md) covers validation, errors and cancelling a read with `pending.cancel()`.
