import type { Reranker, RerankDocument, RerankOptions, RerankResult } from "../rerank/types.js";
import { TessarRagError } from "../errors.js";
import { wordsOf } from "./mock-embedding.js";

const INVALID_CONFIGURATION = "InvalidConfiguration";

function textOf(document: RerankDocument): string {
  return typeof document === "string" ? document : "text" in document ? document.text : document.content.text;
}

/** A reranker without a network: scores each document by the share of the query's distinct words it contains. */
export class MockReranker implements Reranker {
  async rerank<T extends RerankDocument>(query: string, documents: readonly T[], options: RerankOptions = {}): Promise<RerankResult<T>[]> {
    const { topK, scoreThreshold, signal } = options;
    signal?.throwIfAborted();
    if (topK !== undefined && (!Number.isSafeInteger(topK) || topK < 1))
      throw new TessarRagError(INVALID_CONFIGURATION, "topK must be a positive safe integer");
    const queryWords = new Set(wordsOf(query));
    const results = documents.map((document): RerankResult<T> => {
      const words = new Set(wordsOf(textOf(document)));
      const shared = [...queryWords].filter((word) => words.has(word)).length;
      return { document, score: queryWords.size === 0 ? 0 : shared / queryWords.size };
    });
    // Array sort is stable, so ties keep input order.
    return results
      .sort((left, right) => right.score - left.score)
      .filter((result) => scoreThreshold === undefined || result.score >= scoreThreshold)
      .slice(0, topK);
  }
}
