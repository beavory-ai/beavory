---
title: Read documents
description: "Load text, Markdown, HTML and other files."
---

# Read documents

RAG starts with your documents. A reader turns a file into text with its title and metadata.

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

### Output structure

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

### Key points

- **Sources.** Give exactly one of `path`, `url`, `text` or `data`. A path gets its format from the file extension, a URL from its `Content-Type` (or its extension when the type is missing or `application/octet-stream`). Byte input needs a `mimeType`, and inline text defaults to `text/plain`.
- **Formats.** It reads plain text, Markdown, HTML, JSON, CSV, PDF, DOCX and XLSX. HTML and CSV come back as Markdown (`format: "markdown"`). A PDF gives one item per page and an XLSX one per sheet. Another type rejects with `UnsupportedFormat`.
- **No OCR.** A PDF with no text layer, such as a scan, rejects with `ExtractionUnavailable`.
- **Metadata** you pass in the second argument is copied onto every item, and from there onto every chunk. Put what you will filter searches by here: a project, a language, a document ID. Its type is inferred from the value: with `{ metadata: { product: "router" } }`, `result()` returns `Content<{ product: string }>[]`, so `manual[0].metadata.product` is a `string`.
- **Size.** Pass `{ maxBytes }` to reject larger sources with `SourceTooLarge`. Without it, URL responses are capped at 100 MiB and other sources are not capped.
- **Cancel.** Keep the task and call `task.cancel()`; its `result()` rejects with `Cancelled`.
- **HTTP errors.** A URL that answers with an error status rejects with `SourceReadFailed`, with the status in `details`. File system and network errors are thrown unchanged.
