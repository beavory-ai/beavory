import type { Chunk, Content } from "../ingestion/types.js";
import type { JsonObject, ModelRef, Page } from "@beavory/core";

type MetadataScalar = string | number | boolean | null;

/** Keys of `M` whose values are JSON scalars: string, number, boolean or null. */
export type ScalarKeys<M> = { [K in keyof M]-?: Exclude<M[K], undefined> extends MetadataScalar ? K : never }[keyof M];

/**
 * Exact-match metadata conditions: any scalar key on an untyped (`JsonObject`) store, the scalar keys of `M`
 * with their value types on a typed one. Values exclude `undefined`; under `exactOptionalPropertyTypes: false`
 * TypeScript still allows an explicit `undefined` on optional keys, and the built-in stores reject it at runtime.
 */
export type MetadataFilter<M> = [JsonObject] extends [M]
  ? Readonly<Record<string, MetadataScalar>>
  : { readonly [K in ScalarKeys<M>]?: Exclude<M[K], undefined> };

export interface VectorCollectionInfo {
  collection: string;
  model: Readonly<ModelRef>;
  dimensions: number | null;
}

export interface VectorRecord<Metadata extends JsonObject = JsonObject> {
  id: string;
  createdAt: string;
  content: Content<Metadata> | Chunk<Metadata>;
  vector: number[];
}

export interface VectorSearchOptions<Metadata extends JsonObject = JsonObject> {
  /** Maximum candidates to return; defaults to 5. */
  topK?: number;
  /** Inclusive minimum cosine similarity, between -1 and 1; omitted means no threshold. */
  scoreThreshold?: number;
  filter?: VectorFilter<Metadata>;
}

/** One match. `score` is cosine similarity (1 - cosine distance, larger is nearer) from `search`, BM25 relevance (larger is better, not on the cosine scale) from `searchText`, and the backend's native score from `searchNative`. */
export interface SearchResult<Metadata extends JsonObject = JsonObject> {
  id: string;
  createdAt: string;
  content: Content<Metadata> | Chunk<Metadata>;
  score: number;
}

export interface TextSearchOptions<Metadata extends JsonObject = JsonObject> {
  /** Maximum matches to return; defaults to 5. */
  topK?: number;
  filter?: VectorFilter<Metadata>;
}

export interface VectorFilter<Metadata extends JsonObject = JsonObject> {
  source?: { uri?: string; page?: number };
  /** Exact matches on top-level scalar metadata keys; all conditions must match. */
  metadata?: MetadataFilter<Metadata>;
}

export interface VectorListOptions<Metadata extends JsonObject = JsonObject> {
  filter?: VectorFilter<Metadata>;
  /** Opaque `nextCursor` from the previous page; omitted starts at the first record. */
  cursor?: string;
  /** Most records per page; the built-in stores default to 50 and accept 1 to 200. */
  limit?: number;
}

export type VectorDelete<Metadata extends JsonObject = JsonObject> =
  | { ids: readonly string[]; filter?: never }
  | { filter: VectorFilter<Metadata>; ids?: never };

/**
 * Saves contents with their vectors and searches them. `Metadata` is the stored (read) metadata type,
 * `MetadataInput` the type `insert` accepts; they differ when a store transforms metadata on write.
 */
export interface VectorStore<Metadata extends JsonObject = JsonObject, MetadataInput extends JsonObject = Metadata> {
  insert(contents: readonly Content<MetadataInput>[]): Promise<string[]>;
  info(): Promise<VectorCollectionInfo>;
  get(id: string): Promise<VectorRecord<Metadata> | null>;
  list(options?: VectorListOptions<Metadata>): Promise<Page<VectorRecord<Metadata>>>;
  search(query: string, options?: VectorSearchOptions<Metadata>): Promise<SearchResult<Metadata>[]>;
  searchText(query: string, options?: TextSearchOptions<Metadata>): Promise<SearchResult<Metadata>[]>;
  delete(selector: VectorDelete<Metadata>): Promise<number>;
  close(): Promise<void>;
}
