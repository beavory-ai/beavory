---
title: Add documents
description: "Read files, split them into chunks, embed them and store them."
---
# Add documents

Before an Agent can search your documents, they go through three steps: read, split and store. You run them once, and again when a document changes.

## Load a document

`DocumentReader` loads one source and extracts its text. `load()` starts the read and returns a task at once; `result()` waits for it and returns an array of `Content`, even for one document.

```ts
import { DocumentReader } from "@beavory/rag";

const reader = new DocumentReader();

const manual = await reader.load({ source: { path: "./manual.pdf" } }, { metadata: { product: "router" } }).result();
const page = await reader.load({ source: { url: "https://example.com/handbook.md" } }).result();
const upload = await reader
  .load({ source: { data: new TextEncoder().encode("plain text"), mimeType: "text/plain" } })
  .result();
```

**Output structure**

```ts
// manual → one item per PDF page
// [
//   { text: "Reset the router by …", format: "text",
//     source: { uri: "file:///home/app/manual.pdf", page: 1 }, metadata: { product: "router" } },
//   { text: "…", format: "text", source: { uri: "file:///home/app/manual.pdf", page: 2 }, metadata: { product: "router" } }
// ]
//
// inline text → [{ text: "…", format: "markdown", metadata: { project: "handbook" } }]   no source
```

**Key points**

- **Sources.** Give exactly one of `path`, `url`, `text` or `data`. A path gets its format from the file extension, a URL from its `Content-Type` (or its extension when the type is missing or `application/octet-stream`). Byte input needs a `mimeType`, and inline text defaults to `text/plain`.
- **Formats.** It reads plain text, Markdown, HTML, JSON, CSV, PDF, DOCX and XLSX. HTML and CSV come back as Markdown (`format: "markdown"`). A PDF gives one item per page and an XLSX one per sheet. Another type rejects with `UnsupportedFormat`.
- **No OCR.** A PDF with no text layer, such as a scan, rejects with `ExtractionUnavailable`.
- **Metadata** you pass in the second argument is copied onto every item, and from there onto every chunk. Put what you will filter searches by here: a project, a language, a document ID. Its type is inferred from the value: with `{ metadata: { product: "router" } }`, `result()` returns `Content<{ product: string }>[]`, so `manual[0].metadata.product` is a `string`.
- **Size.** Pass `{ maxBytes }` to reject larger sources with `SourceTooLarge`. Without it, URL responses are capped at 100 MiB and other sources are not capped.
- **Cancel.** Keep the task and call `task.cancel()`; its `result()` rejects with `Cancelled`.
- **HTTP errors.** A URL that answers with an error status rejects with `SourceReadFailed`, with the status in `details`. File system and network errors are thrown unchanged.

## Split into chunks

A whole manual is too long to search well or to give to a model. Smaller passages give better matches.

Embeddings work best on passages about one thing, and a model's context is limited, so split each document into chunks before you store it:

```ts
import { DocumentSplitter, type Content } from "@beavory/rag";

const contents: Content[] = [
  {
    text: "# Setup\n\nRun `pnpm dev` to start the app on port 3000.\n\n# Deploy\n\nPush to main. The pipeline deploys after tests pass.",
    format: "markdown",
    metadata: { project: "handbook" },
  },
];

const chunks = new DocumentSplitter({ strategy: "markdown", maxSize: 80 }).chunk(contents);
```

**Output structure**

```ts
// chunks →
// [
//   { text: "# Setup\n\nRun `pnpm dev` to start the app on port 3000.\n\n", format: "markdown",
//     metadata: { project: "handbook" }, position: { contentIndex: 0, start: 0, end: 56 } },
//   { text: "# Deploy\n\nPush to main. The pipeline deploys after tests pass.", format: "markdown",
//     metadata: { project: "handbook" }, position: { contentIndex: 0, start: 56, end: 120 } }
// ]
```

Each chunk is a `Content` with a `position`: `contents[contentIndex].text.slice(start, end)` is its text. It keeps the original text, whitespace included, and copies the source and metadata of the item it came from. Chunks have no ID; the store gives each one an ID when you insert it.

### Choose a strategy

| Strategy | Cuts at | Use it for |
| --- | --- | --- |
| `markdown` | Headings, lists, code blocks and tables, then smaller pieces for blocks that are too long | Markdown, and HTML and CSV, which the reader turns into Markdown |
| `recursive` | Paragraphs, then lines, then words, then characters | Plain text with paragraphs, DOCX, PDF pages |
| `sentence` | Whole sentences, packed up to `maxSize` | Prose where a cut mid-sentence loses meaning |
| `character` | Fixed windows | Text with no structure, such as logs |

- `maxSize` is required. It counts characters (Unicode code points) by default. To count tokens, set `unit: "tokens"` and pass `tokenizer: { count: (text) => … }` that uses the tokenizer of the model the chunks go to, usually the embedding model.
- `overlap` repeats up to that much text from the end of the previous chunk, so a sentence cut at a boundary still appears whole somewhere. It defaults to `0`, must be less than `maxSize`, and may be smaller to keep a boundary.
- Headings are not repeated in later chunks. A chunk from the middle of a long section does not say which section it is from, so put the document title or section in metadata if the model needs it.
- `chunk()` is synchronous and makes no model calls. Invalid options throw `BeavoryRagError`.

## Store chunks

A vector store keeps your chunks and finds the ones closest to a question. Beavory has stores for libSQL, PostgreSQL and MongoDB.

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

## Embedding models

An embedding model turns text into vectors. Beavory has one for OpenAI-compatible endpoints, and any other fits behind a small interface.

To use another embedding API, implement `EmbeddingModel`. No base class is needed:

```ts
import type { EmbeddingModel } from "@beavory/rag";

const EMBED_URL = "http://localhost:8080/embed";

export class LocalEmbedding implements EmbeddingModel {
  readonly ref = { providerId: "local", modelId: "bge-small-en-v1.5" };

  async embedDocuments(
    input: readonly (string | { text: string })[],
    options: { signal?: AbortSignal } = {},
  ): Promise<number[][]> {
    const texts = input.map((item) => (typeof item === "string" ? item : item.text));
    const response = await fetch(EMBED_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inputs: texts }),
      signal: options.signal,
    });
    if (!response.ok) throw new Error(`Embedding request failed: HTTP ${response.status}`);
    return (await response.json()) as number[][];
  }

  async embedQuery(input: string, options: { signal?: AbortSignal } = {}): Promise<number[]> {
    const [vector] = await this.embedDocuments([input], options);
    return vector!;
  }
}
```

- `embedDocuments()` returns one vector per input, in the same order. Every vector must have the same length and contain finite numbers that are not all zero; the store rejects anything else before it writes.
- `ref` is how a collection recognizes the model. Change `modelId` whenever the model changes, so a collection built with the old model rejects the new one instead of mixing vectors.
- Batching, retries and timeouts are yours. The store calls `embedDocuments()` once per `insert()`, so split very large inserts yourself if your API limits a request.
- Pass the `signal` option to your requests. A caller that aborts it expects the call to reject with the signal's reason. `OpenAIEmbedding` does this, and also starts no further batch after an abort.

`OpenAIEmbedding` implements the same interface for any endpoint that speaks the OpenAI embeddings protocol, with `dimensions`, `timeout` and `maxRetries` options; see its [README](../../../../packages/openai/README.md#embeddings). To store vectors in another database, implement `VectorStore`; see the [RAG reference](../../reference/rag.md#vectorstore).
