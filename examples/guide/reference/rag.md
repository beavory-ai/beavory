---
title: RAG
description: DocumentReader, DocumentSplitter, the EmbeddingModel, VectorStore and Reranker contracts, the built-in vector stores, the reranker, the test doubles and RAG errors.
---

# RAG

`@beavory/rag` reads sources into text (`DocumentReader`) and splits text into chunks (`DocumentSplitter`). It also defines three contracts that other packages implement: `EmbeddingModel` turns text into vectors, `VectorStore` saves chunks with their vectors and searches them, and `Reranker` reorders candidates. Beavory provides `OpenAIEmbedding` and `OpenAIReranker` in `@beavory/openai` and vector stores for libSQL, PostgreSQL and MongoDB. For another embedding API, database or reranker, implement the contract yourself.

None of it needs an Agent, Controller or Session, and nothing is sent to a model automatically. The [RAG guide](../docs/rag/index.md) shows the full pipeline.

## Usage example

```ts
import { DocumentReader, DocumentSplitter } from "@beavory/rag";
import { OpenAIEmbedding } from "@beavory/openai";
import { LibsqlVectorStore } from "@beavory/libsql/vector";
import Database from "libsql";

const contents = await new DocumentReader().load({ source: { path: "./manual.pdf" } }).result();
const chunks = new DocumentSplitter({ strategy: "recursive", maxSize: 1000, overlap: 100 }).chunk(contents);

const database = new Database("./vectors.db");
const store = new LibsqlVectorStore({
  database,
  embedding: new OpenAIEmbedding({ apiKey: process.env.OPENAI_API_KEY, model: "text-embedding-3-small" }),
});
try {
  await store.insert(chunks);
  console.log(await store.search("How do I reset the device?", { topK: 5 }));
} finally {
  await store.close();
  database.close();
}
```

## DocumentReader

```ts
new DocumentReader()
load<Metadata extends JsonObject>(input: ReadInput, options: ReadOptions<Metadata> & { metadata: Metadata }): ReadTask<Metadata>
load(input: ReadInput, options?: ReadOptions): ReadTask
```

`load()` validates the input, starts the read and returns a task at once. Invalid input throws synchronously. The metadata type is inferred from `metadata`; if you pass a type argument, `metadata` is required.

| `ReadInput` field | Type | Description |
| --- | --- | --- |
| `id` | `string` | Task ID. Default: a generated UUID. Two active reads on one reader cannot share an ID (`RegistrationConflict`). |
| `source` (required) | `ReadSource` | Exactly one of the forms below. |

| `ReadSource` form | Behavior |
| --- | --- |
| `{ path }` | Reads a local file. The format comes from the extension. |
| `{ url }` | Fetches an HTTP(S) URL. The format comes from `Content-Type`, or from the URL extension when the type is missing or `application/octet-stream`. URLs with credentials are rejected. |
| `{ text, mimeType? }` | Reads inline text. `mimeType` defaults to `text/plain`. |
| `{ data, mimeType }` | Reads a `Uint8Array`. `mimeType` is required. |

| `ReadOptions` field | Type | Description |
| --- | --- | --- |
| `metadata` | `JsonObject` | Copied onto every result. Default `{}`. Its type is inferred as the task's `Metadata`. |
| `maxBytes` | `number` | Positive integer. A larger source rejects with `SourceTooLarge`. Without it, URL responses are capped at 100 MiB and other sources are not capped. It does not cap the extracted text. |

`ReadTask<Metadata>` has `id`, `result(): Promise<Content<Metadata>[]>` (the same promise on every call) and `cancel(reason?)`, which rejects the pending result with `Cancelled`. Cancelling after completion does nothing.

### Formats

| Input | Extensions | MIME types | Result `format` |
| --- | --- | --- | --- |
| Plain text | `.txt` | `text/plain` | `text` |
| Markdown | `.md`, `.markdown` | `text/markdown`, `text/x-markdown` | `markdown` |
| HTML | `.html`, `.htm` | `text/html`, `application/xhtml+xml` | `markdown` (converted) |
| JSON | `.json` | `application/json`, `text/json` | `text` (validated, returned unchanged) |
| CSV | `.csv` | `text/csv`, `application/csv` | `markdown` (a table; the first row is the header) |
| PDF | `.pdf` | `application/pdf` | `text`, one result per page |
| DOCX | `.docx` | `application/vnd.openxmlformats-officedocument.wordprocessingml.document` | `text` |
| XLSX | `.xlsx` | `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` | `text`, one result per sheet |

Text is decoded as UTF-8; invalid bytes reject. A PDF without a text layer rejects with `ExtractionUnavailable`: there is no OCR. Binary formats need `path`, `url` or `data` input.

### Content

```ts
interface Content<Metadata extends JsonObject = JsonObject> {
  text: string;
  format: "text" | "markdown";
  source?: { uri?: string; page?: number };
  metadata: Metadata;
}
```

`source.uri` is an absolute `file:` URL for paths and the final response URL, without credentials, query or fragment, for HTTP sources. Inline sources have no URI. `source.page` is the one-based page number, set for PDF results only.

## DocumentSplitter

```ts
new DocumentSplitter(options: SplitOptions)
chunk(input: Content | readonly Content[]): Chunk[]
```

`chunk()` is synchronous and handles each `Content` on its own, in order. Empty input returns `[]`.

| `SplitOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `strategy` (required) | `SplitStrategy` | | `character` (fixed windows), `recursive` (paragraphs, then lines, then words), `sentence` (whole sentences) or `markdown` (headings, lists, code blocks and tables). |
| `maxSize` (required) | `number` | | Largest chunk, in `unit`. Positive integer. |
| `overlap` | `number` | `0` | Most text repeated from the previous chunk. Less than `maxSize`. It may be smaller to keep a boundary. |
| `unit` | `"characters" \| "tokens"` | `"characters"` | Characters count Unicode code points. |
| `tokenizer` | `{ count(text): number }` | | Required for `tokens`. Use the tokenizer of the model the chunks go to. |

```ts
interface Chunk<Metadata extends JsonObject = JsonObject> extends Content<Metadata> {
  position: { contentIndex: number; start: number; end: number };
}
```

`contentIndex` is the index of the source `Content`. `start` and `end` (exclusive) are UTF-16 offsets, so `contents[contentIndex].text.slice(start, end)` is the chunk's text. Chunks keep the original text and copy the source and metadata. They have no ID. Invalid options or a single character larger than a token budget throw `BeavoryRagError`.

## EmbeddingModel

```ts
interface EmbeddingModel {
  readonly ref: Readonly<ModelRef>;
  embedDocuments(input: readonly (string | { text: string })[], options?: { signal?: AbortSignal }): Promise<number[][]>;
  embedQuery(input: string, options?: { signal?: AbortSignal }): Promise<number[]>;
}
```

Implement this interface to use another embedding API; no base class is needed. `embedDocuments` returns one vector per input, in order; `Content` and `Chunk` objects are accepted for their `text`. `embedQuery` returns one vector. An aborted `signal` rejects the call with the signal's reason. `ref` identifies the model; vector stores save it per collection.

`OpenAIEmbedding` from `@beavory/openai` implements it for the OpenAI embeddings protocol. It passes `signal` to every request and starts no further batch after an abort. See its [README](../../../packages/openai/README.md#embeddings) for batching and request options.

## VectorStore

```ts
interface VectorStore<Metadata extends JsonObject = JsonObject, MetadataInput extends JsonObject = Metadata>
```

Implement this interface to store vectors in another database. The built-in stores implement it. `Metadata` is the metadata type of stored records and results; `MetadataInput` is what `insert` accepts. They differ only when a store transforms metadata on write. Both default to `JsonObject`.

### insert()

```ts
insert(contents: readonly Content<MetadataInput>[]): Promise<string[]>
```

Embeds and saves `Content<MetadataInput>` or `Chunk<MetadataInput>` objects in one atomic step. Returns the new IDs. Inserting the same content again adds new records. An empty list makes no model call.

### info()

```ts
info(): Promise<VectorCollectionInfo>
```

`{ collection, model, dimensions }`. `dimensions` is `null` until the first insert.

### get()

```ts
get(id: string): Promise<VectorRecord<Metadata> | null>
```

One record: `{ id, createdAt, content, vector }`.

### list()

```ts
list(options?: VectorListOptions<Metadata>): Promise<Page<VectorRecord<Metadata>>>
```

One page of records matching `filter`, oldest first.

### search()

```ts
search(query: string, options?: VectorSearchOptions<Metadata>): Promise<SearchResult<Metadata>[]>
```

Embeds `query` and returns the nearest records.

### searchBM25()

```ts
searchBM25(query: string, options?: TextSearchOptions<Metadata>): Promise<SearchResult<Metadata>[]>
```

Keyword search. Makes no model call.

### delete()

```ts
delete(selector: VectorDelete<Metadata>): Promise<number>
```

Deletes by `{ ids }` or by `{ filter }`. Returns the count.

### close()

```ts
close(): Promise<void>
```

Closes the store. Calling it again does nothing. After it, every other method rejects with `Disposed`. It never closes the database connection you passed in.

### searchNative()

```ts
searchNative(query: string, options?: TextSearchOptions<Metadata>): Promise<SearchResult<Metadata>[]>
```

The database's own keyword search. Only the PostgreSQL and MongoDB stores add it; it is not part of the interface.

### Options, filters and limits

| `VectorSearchOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `topK` | `number` | `5` | Most results to return, from 1 to 1000. |
| `scoreThreshold` | `number` | none | Lowest cosine similarity to keep, from -1 to 1. |
| `filter` | `VectorFilter` | | Applied before `topK`. |

`SearchResult` has `id`, `createdAt`, `content` and `score`. From `search()` the score is the cosine similarity (1 minus the cosine distance), where higher is closer; it is not a percentage. `TextSearchOptions` has `topK` (default 5) and `filter`; from `searchBM25()` the `score` is a BM25 relevance, on another scale than cosine scores. Combining the two lists is up to you.

`VectorListOptions` has `filter`, `cursor` and `limit` (the most records per page). `list()` returns a `Page` (exported by `@beavory/core`): `{ items, nextCursor }`. Pass `nextCursor` as `cursor` to get the next page; it is `null` on the last page. A cursor is opaque: use it only with the store and filter that returned it. The built-in stores default `limit` to 50 and accept 1 to 200; other values fail with `InvalidConfiguration`. Their cursor marks the last record returned, so records inserted or deleted between pages never make a page skip or repeat a record, and a cursor that is not a `nextCursor` from the same collection fails with `InvalidData`.

`VectorFilter<Metadata>` is `{ source?: { uri?, page? }; metadata? }`. On an untyped store (metadata type `JsonObject`), `metadata` takes any top-level key with a `string`, `number`, `boolean` or `null` value. On a store with a metadata type, it takes only the keys of that type whose values are such scalars, with their value types; arrays, objects and unknown keys are type errors. Every condition must match exactly. A value of `undefined` is a malformed filter, which the built-in stores reject with `InvalidConfiguration` like any other malformed option; TypeScript catches it at compile time only with `exactOptionalPropertyTypes`.

The built-in stores reject malformed `list`, `search`, `searchBM25` and `delete` options with `InvalidConfiguration`, and so does `searchNative(query, options?)`, which only the PostgreSQL and MongoDB stores add and which returns `Promise<SearchResult<Metadata>[]>` with the same `topK` and `filter` options as `searchBM25()`.

A collection saves the `ref` of its embedding model. Opening it with another model rejects, so vectors from different models never mix. The vector length is fixed by the first insert.

Every built-in store applies the same limits, and a store you write should too:

- `topK` is a positive safe integer of at most 1000, default 5. Anything else is `InvalidConfiguration`. `search` returns `min(topK, matching records)` before `scoreThreshold` is applied: an approximate index may change which records come back, not how many. The only exceptions are a store whose search index lags (MongoDB, right after a write) and PostgreSQL's note on dead tuples.
- Text, metadata keys and values, source values and query strings must not contain U+0000 or lone surrogates (core's `hasUnstorableText`). `insert` rejects them with `InvalidData` before calling the embedding model, and so do `search`, `searchBM25` and `searchNative` for the query. `details` holds `target` (`"metadata"` for metadata, `"input"` for text, source and queries), `issues: ["value: expected text without U+0000 or lone surrogates"]` and, on insert, the content's `index`. Values never appear in the error.
- Each source value and each top-level scalar metadata value has a filter token, `canonicalJson([scope, key, value])` with `scope` `"source"` or `"metadata"`; MongoDB stores it, libSQL and PostgreSQL only measure it. A token longer than 32766 UTF-8 bytes, MongoDB Search's term limit, is rejected with `InvalidData` before embedding, on every backend, with `issues: ["value: expected a filter token of at most 32766 UTF-8 bytes"]`.
- A filter whose key or value holds U+0000 or a lone surrogate, or whose token would exceed 32766 bytes, could never match a stored record, so `list`, `search`, `searchBM25`, `searchNative` and `delete` reject it with `InvalidConfiguration`, like any other malformed filter.
- Vectors longer than the backend's native maximum are rejected with `InvalidData` before anything is written: 65536 dimensions on libSQL, 2000 on PostgreSQL (pgvector HNSW) and 8192 on MongoDB (Vector Search).
- After `close()` (idempotent), every method rejects `Disposed`.
- Once `insert` resolves, `get`, `list` and `delete` see the records. `search` and `searchBM25` can lag on a backend whose search index updates asynchronously (MongoDB).
- `searchNative` exists only on the PostgreSQL and MongoDB stores.

### Built-in stores

| Store | Import | Options | Needs |
| --- | --- | --- | --- |
| `LibsqlVectorStore` | `@beavory/libsql/vector` | `database`, `embedding`, `collection` (default `"default"`), `namespace`, `metadataSchema` | `libsql`. BM25 uses SQLite FTS5. |
| `PostgresqlVectorStore` | `@beavory/postgresql/vector` | `pool`, `embedding`, `schema` (default `"public"`), `namespace`, `collection` (default `"default"`), `metadataSchema` | The pgvector extension; `pg_search` for BM25. Adds `searchNative()`. |
| `MongoDBVectorStore` | `@beavory/mongodb/vector` | `database`, `embedding`, `namespace`, `collection` (default `"default"`), `metadataSchema` | A replica set or sharded cluster; a Search deployment for vector and BM25 search. Adds `searchNative()`. |

`metadataSchema` is an optional zod schema whose output is a JSON object. The store's `Metadata` type is inferred as its output and `MetadataInput` as its input; without it both are `JsonObject`. A metadata type you write yourself must be a `type` alias or inferred from zod, because an `interface` is not assignable to `JsonObject`. `insert()` parses every content's metadata before calling the embedding model, with async refinements and transforms allowed, and stores the output. A failure saves nothing and throws `InvalidData` with `details: { target: "metadata", index, issues }`, where `index` is the content's position and `issues` lists paths and expectations, never values; output that is not an object reports `["result: expected object"]`. Stored records are not parsed again on read.

Each needs `@beavory/rag` installed. Beavory never installs database extensions. See the [libSQL](../../../plugins/database/libsql/README.md#independent-vector-storage), [PostgreSQL](../../../plugins/database/postgresql/README.md#independent-vector-storage) and [MongoDB](../../../plugins/database/mongodb/README.md#independent-vector-storage) READMEs for indexes and limits.

## Reranker

```ts
type RerankDocument = string | { text: string } | { content: { text: string } };

interface Reranker {
  rerank<T extends RerankDocument>(
    query: string,
    documents: readonly T[],
    options?: { topK?: number; scoreThreshold?: number; signal?: AbortSignal },
  ): Promise<RerankResult<T>[]>;
}

interface RerankResult<T> { document: T; score: number }
```

Implement this interface to use another reranking API; no base class is needed. Return the original candidates as `document`, best first, at most `topK` of them, without those below `scoreThreshold`. An aborted `signal` rejects with its reason. The [RAG guide](../docs/rag/search.md#write-your-own-reranker) shows an implementation.

## OpenAIReranker

```ts
import { OpenAIReranker } from "@beavory/openai";

new OpenAIReranker(options: { endpoint: string; apiKey: string; model: string; fetch?: typeof fetch })
rerank<T>(query: string, candidates: readonly T[], options?: { topK?: number; scoreThreshold?: number; signal?: AbortSignal }): Promise<{ document: T; score: number }[]>
```

Implements `Reranker`. Sends `{ model, query, documents, top_n }` to `endpoint` and returns the best candidates, each with the provider's `score`. Candidates can be strings, `{ text }` objects or search results (`{ content: { text } }`). `topK` defaults to 5. An aborted `signal` rejects with its reason. See the [README](../../../packages/openai/README.md#rerank-candidates).

## Testing

`@beavory/rag/testing` holds an embedding model and a reranker that need no network or API key, so tests of RAG code give the same results on every run, with any test runner. [`vectorStoreConformance`](#vectorstoreconformance), the suite every `VectorStore` must pass, has its own entry, `@beavory/rag/testing/vector-store-conformance`, because it needs `vitest`, an optional peer dependency.

```ts
import { MockEmbedding, MockReranker } from "@beavory/rag/testing";

new MockEmbedding(options?: { dimensions?: number; modelId?: string })
new MockReranker()
```

### MockEmbedding

Implements `EmbeddingModel`. Each vector counts the text's words, hashed into `dimensions` slots, so texts that share words are near each other and the same text always gives the same vector, in any instance. Words are runs of letters and digits, compared in lowercase. A text without words, such as `""` or `"!!!"`, gives `[1, 0, ...]`, because the stores reject a zero vector.

| Option | Default | Description |
| --- | --- | --- |
| `dimensions` | `64` | Vector length, a positive safe integer. |
| `modelId` | `"test"` | The `modelId` of `ref`, a nonempty string. `ref.providerId` is `"mock"`. |

Other option keys and invalid values throw `InvalidConfiguration`. An aborted `signal` rejects with its reason.

### MockReranker

Implements `Reranker`. A document's score is the share of the query's distinct words it contains, from 0 to 1, and 0 for every document when the query has no words. Results are sorted best first, with equal scores in input order. `scoreThreshold` keeps scores at or above it and `topK`, a positive safe integer, keeps at most that many; without `topK` every document is returned. An invalid `topK` rejects with `InvalidConfiguration` and an aborted `signal` with its reason.

### vectorStoreConformance()

```ts
import { vectorStoreConformance } from "@beavory/rag/testing/vector-store-conformance";

vectorStoreConformance(
  name: string,
  factory: (options: { embedding: EmbeddingModel }) => Promise<VectorStore>,
  options?: { settle?(store: VectorStore): Promise<void>; maxDimensions?: number },
): void
```

Registers a Vitest `describe(name)` block with the contract every `VectorStore` must meet. Each test calls `factory` with a `MockEmbedding` of 16 dimensions and closes the store afterwards. Every call must return a fresh, empty collection that uses that model and is isolated from the collections of other calls: give each a distinct collection name, as below, or records and cursors from one test reach another. The tests check:

- `insert` returns one id per content in order; `get` returns the content and its vector, or `null` for an unknown id; `info().model` is the embedding's `ref`.
- `get`, `list` and `delete` see records as soon as `insert` resolves.
- A query equal to a document's text ranks that document first, with a score of at least 0.99.
- Over 60 records, `topK: 50` returns 50 results unfiltered and `min(50, matches)` filtered; the default `topK` returns 5.
- `topK` 0, 1.5 or 1001 and a `scoreThreshold` of 2 reject `InvalidConfiguration`; `scoreThreshold` is inclusive.
- `list` with `limit: 2` returns every record once, in insertion order; `limit` 0 or 201 rejects `InvalidConfiguration`; a garbled cursor or one from another collection rejects `InvalidData`.
- `delete` by ids or by filter returns the count, and the records leave `get`, `list` and `search`.
- U+0000, lone surrogates and a filter token (`canonicalJson([scope, key, value])`) over 32766 UTF-8 bytes reject `InvalidData` with `details.target`, the fixed issue and the content's `index`, before the embedding model is called, and with nothing stored. A query holding U+0000 rejects the same way from `search` and `searchBM25`.
- With `maxDimensions`, vectors one longer than it reject `InvalidData` with nothing stored. Without it the case is skipped, for a store that has no maximum.
- `close()` twice resolves, then every method, `searchBM25` included, rejects `Disposed`.

`searchBM25` and `searchNative` results are not covered, because their engines differ by backend. Pass `settle` when your store's search index updates asynchronously: the suite calls it after inserts and before every `search`, and it should resolve once searches reflect every insert and delete. With `settle`, each test may run for up to 5 minutes instead of Vitest's `testTimeout`, because a search index can take that long to build. `maxDimensions` must be a positive safe integer, or registering the suite throws `InvalidConfiguration`. Pass `maxDimensions` when your store has a largest vector length. Beavory runs the suite on its libSQL, PostgreSQL and MongoDB stores with `maxDimensions` 65536, 2000 and 8192; the MongoDB run also passes a `settle` that polls until search returns every listed record.

```ts
import { randomUUID } from "node:crypto";
import Database from "libsql";
import { afterEach } from "vitest";
import { LibsqlVectorStore } from "@beavory/libsql/vector";
import { vectorStoreConformance } from "@beavory/rag/testing/vector-store-conformance";

const databases: Database.Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

vectorStoreConformance("libsql vector store", async ({ embedding }) => {
  const database = new Database(":memory:");
  databases.push(database);
  // A distinct collection name per call keeps every test's records and cursors apart.
  return new LibsqlVectorStore({ database, embedding, collection: randomUUID() });
}, { maxDimensions: 65536 });
```

## Errors

`BeavoryRagError` extends `BeavoryError`; check it with `BeavoryRagError.isInstance(error)`. Codes include `InvalidConfiguration`, `InvalidData`, `RegistrationConflict`, `UnsupportedFormat`, `SourceTooLarge`, `SourceReadFailed` (non-success HTTP status, with `status` and URL in `details`), `ExtractionUnavailable`, `Cancelled` and, from the built-in vector stores, `Disposed` (any call after `close()`) and `InvalidState` (MongoDB, while a search index is not ready yet). File system, network and parser errors are thrown unchanged.

## Related

- [RAG guide](../docs/rag/index.md)
- [RAG package README](../../../packages/rag/README.md)
- [Model providers](model-provider.md): `ModelRef`
- [Errors](errors.md)
- [Testing](testing.md)
