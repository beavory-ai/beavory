import type { Reranker, RerankDocument, RerankOptions, RerankResult } from "../rerank/types.js";
import { BeavoryRagError } from "../errors.js";
import { wordsOf } from "./mock-embedding.js";

const ERROR_CODE = {
  INVALID_CONFIGURATION: "InvalidConfiguration",
  INVALID_DATA: "InvalidData",
} as const;

function textOf(document: unknown): string {
  const text = typeof document === "string" ? document
    : document && typeof document === "object"
      ? "text" in document ? document.text : (document as { content?: { text?: unknown } }).content?.text : undefined;
  if (typeof text !== "string") throw new BeavoryRagError(ERROR_CODE.INVALID_DATA, "Rerank candidates must contain string text");
  return text;
}

/** A reranker without a network: scores each document by the share of the query's distinct words it contains. */
export class MockReranker implements Reranker {
  /** Validates like `OpenAIReranker`: bad query or candidates are InvalidData, bad options InvalidConfiguration. */
  async rerank<T extends RerankDocument>(query: string, documents: readonly T[], options: RerankOptions = {}): Promise<RerankResult<T>[]> {
    if (typeof query !== "string" || !Array.isArray(documents))
      throw new BeavoryRagError(ERROR_CODE.INVALID_DATA, "Rerank requires a string query and an array of candidates");
    if (!options || typeof options !== "object" || Array.isArray(options))
      throw new BeavoryRagError(ERROR_CODE.INVALID_CONFIGURATION, "Rerank options must be an object");
    const { topK, scoreThreshold, signal } = options;
    if (signal !== undefined && !(signal instanceof AbortSignal))
      throw new BeavoryRagError(ERROR_CODE.INVALID_CONFIGURATION, "signal must be an AbortSignal");
    if (topK !== undefined && (!Number.isSafeInteger(topK) || topK < 1))
      throw new BeavoryRagError(ERROR_CODE.INVALID_CONFIGURATION, "topK must be a positive safe integer");
    if (scoreThreshold !== undefined && (typeof scoreThreshold !== "number" || !Number.isFinite(scoreThreshold)))
      throw new BeavoryRagError(ERROR_CODE.INVALID_CONFIGURATION, "scoreThreshold must be finite");
    const texts = documents.map(textOf);
    signal?.throwIfAborted();
    const queryWords = new Set(wordsOf(query));
    const results = documents.map((document, index): RerankResult<T> => {
      const words = new Set(wordsOf(texts[index]!));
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
