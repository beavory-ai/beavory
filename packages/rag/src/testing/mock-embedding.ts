import { createHash } from "node:crypto";
import type { ModelRef } from "@beavory/core";
import type { EmbeddingModel } from "../embedding/types.js";
import { BeavoryRagError } from "../errors.js";

const MOCK_PROVIDER_ID = "mock";
const DEFAULT_MODEL_ID = "test";
const DEFAULT_DIMENSIONS = 64;
const INVALID_CONFIGURATION = "InvalidConfiguration";
const OPTION_KEYS: ReadonlySet<string> = new Set(["dimensions", "modelId"]);
const WORD = /[\p{L}\p{N}]+/gu;

export interface MockEmbeddingOptions {
  /** Vector length. Default 64. */
  dimensions?: number;
  /** Default `"test"`. */
  modelId?: string;
}

/** @internal The lowercase words of a text: runs of letters and digits. */
export function wordsOf(text: string): string[] {
  return text.toLowerCase().match(WORD) ?? [];
}

function vectorOf(text: string, dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  for (const word of wordsOf(text)) {
    const hash = createHash("sha256").update(word).digest();
    vector[hash.readUInt32BE(0) % dimensions]! += (hash[4]! & 1) === 1 ? 1 : -1;
  }
  // Backends reject a zero vector; text without words still gets a direction.
  if (!vector.some((value) => value !== 0)) vector[0] = 1;
  return vector;
}

function invalid(message: string): never {
  throw new BeavoryRagError(INVALID_CONFIGURATION, message);
}

/** An embedding model without a network: feature-hashed word counts, so texts that share words are near each other. */
export class MockEmbedding implements EmbeddingModel {
  readonly ref: Readonly<ModelRef>;
  readonly dimensions: number;

  constructor(options: MockEmbeddingOptions = {}) {
    if (options === null || typeof options !== "object" || Array.isArray(options))
      invalid("MockEmbedding options must be an object");
    for (const key of Object.keys(options))
      if (!OPTION_KEYS.has(key)) invalid(`Unknown MockEmbedding option: ${key}`);
    const { dimensions = DEFAULT_DIMENSIONS, modelId = DEFAULT_MODEL_ID } = options;
    if (!Number.isSafeInteger(dimensions) || dimensions < 1)
      invalid("MockEmbedding dimensions must be a positive safe integer");
    if (typeof modelId !== "string" || modelId.length === 0)
      invalid("MockEmbedding modelId must be a nonempty string");
    this.ref = Object.freeze({ providerId: MOCK_PROVIDER_ID, modelId });
    this.dimensions = dimensions;
  }

  async embedDocuments(input: readonly (string | { text: string })[], options: { signal?: AbortSignal } = {}): Promise<number[][]> {
    options.signal?.throwIfAborted();
    return input.map((item) => vectorOf(typeof item === "string" ? item : item.text, this.dimensions));
  }

  async embedQuery(input: string, options: { signal?: AbortSignal } = {}): Promise<number[]> {
    options.signal?.throwIfAborted();
    return vectorOf(input, this.dimensions);
  }
}
