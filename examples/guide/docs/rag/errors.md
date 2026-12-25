---
title: RAG errors
description: "The errors of readers, stores and models, and what to do."
---

# RAG errors

RAG calls files, a database and model APIs, and each can fail in its own way.

## Handle errors

Errors that Beavory raises are `BeavoryRagError`, with a `code`:

```ts
import { DocumentReader, BeavoryRagError } from "@beavory/rag";

try {
  await new DocumentReader().load({ source: { path: "./scan.pdf" } }).result();
} catch (error) {
  if (BeavoryRagError.isInstance(error) && error.code === "ExtractionUnavailable") {
    console.error("This PDF has no text layer. Run OCR on it first.");
  } else throw error;
}
```

| Code | When |
| --- | --- |
| `InvalidConfiguration` | Invalid options, such as bytes without a `mimeType`, a malformed filter or a `limit` above 200, or a collection opened with another embedding model |
| `InvalidData` | Data failed a check, such as metadata that fails `metadataSchema`, text holding U+0000 or a cursor from another collection |
| `UnsupportedFormat` | The reader does not support the file type |
| `SourceTooLarge` | The source is larger than `maxBytes` |
| `SourceReadFailed` | A URL answered with an error status |
| `ExtractionUnavailable` | A PDF has no text to extract |
| `Cancelled` | You cancelled the read |
| `Disposed` | A vector store was used after `close()` |
| `InvalidState` | A MongoDB search index is still being built; try again later |

Errors from the file system, the network, a parser or your embedding model are thrown unchanged, so check for them with their own types.
