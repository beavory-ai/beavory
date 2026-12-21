/** A candidate a reranker can read: a string, an object with `text`, or a search result or record with `content.text`. */
export type RerankDocument = string | { text: string } | { content: { text: string } };

export interface RerankOptions {
  /** Most results to return. */
  topK?: number;
  /** Lowest score to keep, on the reranker's own scale; omitted means no threshold. */
  scoreThreshold?: number;
  /** An aborted signal rejects with its reason. */
  signal?: AbortSignal;
}

export interface RerankResult<T> {
  /** The original candidate, unchanged. */
  document: T;
  score: number;
}

/** Reorders candidates by relevance to a query. Results are the original candidates, best first. */
export interface Reranker {
  rerank<T extends RerankDocument>(query: string, documents: readonly T[], options?: RerankOptions): Promise<RerankResult<T>[]>;
}
