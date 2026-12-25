---
title: Split into chunks
description: "Cut documents into passages that are easy to find."
---

# Split into chunks

A whole manual is too long to search well or to give to a model. Smaller passages give better matches.

## Chunk a document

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

### Output structure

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
