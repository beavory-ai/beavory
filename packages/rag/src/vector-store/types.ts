import type { Chunk, Content } from "../ingestion/types.js";
import type { ModelRef } from "@tessar/core";

export interface VectorCollectionInfo {
  collection: string;
  model: Readonly<ModelRef>;
  dimensions: number | null;
}

export interface VectorRecord {
  id: string;
  createdAt: string;
  content: Content | Chunk;
  vector: number[];
}

export interface VectorSearchOptions {
  /** Maximum candidates to return; defaults to 5. */
  topK?: number;
  /** Inclusive minimum cosine similarity, between -1 and 1; omitted means no threshold. */
  scoreThreshold?: number;
  filter?: VectorFilter;
}

/** One match. `score` is cosine similarity (1 - cosine distance, larger is nearer) from `search`, BM25 relevance (larger is better, not on the cosine scale) from `searchText`, and the backend's native score from `searchNative`. */
export interface SearchResult {
  id: string;
  createdAt: string;
  content: Content | Chunk;
  score: number;
}

export interface TextSearchOptions {
  /** Maximum matches to return; defaults to 5. */
  topK?: number;
  filter?: VectorFilter;
}

export interface VectorFilter {
  source?: { uri?: string; page?: number };
  /** Exact matches on top-level metadata keys; all conditions must match. */
  metadata?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface VectorListOptions {
  filter?: VectorFilter;
  limit?: number;
  offset?: number;
}

export type VectorDelete =
  | { ids: readonly string[]; filter?: never }
  | { filter: VectorFilter; ids?: never };

export interface VectorStore {
  insert(contents: readonly (Content | Chunk)[]): Promise<string[]>;
  info(): Promise<VectorCollectionInfo>;
  get(id: string): Promise<VectorRecord | null>;
  list(options?: VectorListOptions): Promise<VectorRecord[]>;
  search(query: string, options?: VectorSearchOptions): Promise<SearchResult[]>;
  searchText(query: string, options?: TextSearchOptions): Promise<SearchResult[]>;
  delete(selector: VectorDelete): Promise<number>;
  close(): Promise<void>;
}
