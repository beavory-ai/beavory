import type { ModelRef } from "@beavory/core";

/** Shared shape for provider or application embedding implementations. */
export interface EmbeddingModel {
  readonly ref: Readonly<ModelRef>;
  /** Embed strings or each object's text, preserving input order. An aborted `signal` rejects with its reason. */
  embedDocuments(input: readonly (string | { text: string })[], options?: { signal?: AbortSignal }): Promise<number[][]>;
  /** Return the vector for a single search query. An aborted `signal` rejects with its reason. */
  embedQuery(input: string, options?: { signal?: AbortSignal }): Promise<number[]>;
}
