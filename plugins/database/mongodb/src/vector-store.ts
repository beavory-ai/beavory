import { createHash, randomUUID } from "node:crypto";
import { MongoServerError, type Db, type Collection, type Document, type ClientSession } from "mongodb";
import { canonicalJson, immutable, requireSchema, TessarError, type JsonObject, type ModelRef, type Page } from "@tessar/core";
import {
  TessarRagError, type EmbeddingModel, type Content, type Chunk, type VectorStore,
  type VectorCollectionInfo, type VectorRecord, type VectorListOptions, type VectorDelete,
  type VectorSearchOptions, type TextSearchOptions, type SearchResult,
} from "@tessar/rag";
import { openDatabase, type Database } from "./database.js";
import { transaction } from "./transaction.js";
import { MONGO_ERROR_CODE } from "./error-codes.js";
import type { z } from "zod";
import {
  callOptions, contentsInput, cursorSequence, encodeCursor, listLimit, parseMetadata, vectorsInput,
  invalid, keys, nonempty, object, predicate, filterTokens, top, textTerms,
} from "./vector-validation.js";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const VECTOR_INDEX = "tessar_vector";
const BM25_INDEX = "tessar_bm25";
/** MongoDB's `$vectorSearch` accepts at most 10000 ANN candidates. */
const MAX_VECTOR_CANDIDATES = 10000;
/** Candidates per requested result; MongoDB recommends 10-20x topK for recall. */
const VECTOR_CANDIDATE_FACTOR = 20;
const BM25_TEXT_MAPPING = {
  type: "string", similarity: { type: "bm25" },
  indexOptions: "offsets", store: true, norms: "include",
} as const;

export interface MongoDBVectorStoreOptions<Metadata extends JsonObject = JsonObject, MetadataInput extends JsonObject = Metadata> {
  database: Db;
  embedding: EmbeddingModel;
  namespace?: string;
  collection?: string;
  /** Parses each content's metadata on insert; the store saves and returns the schema's output. */
  metadataSchema?: z.ZodType<Metadata, MetadataInput>;
}

interface CollectionInfo {
  _id: string;
  model: string;
  dimensions: number | null;
  sequence: number;
}
interface Row {
  _id: string;
  createdAt: string;
  content: string;
  text: string;
  vector: number[];
  filterTokens: string[];
  sequence: number;
}
interface SearchIndex {
  name: string;
  type?: string;
  latestDefinition?: Document;
  queryable?: boolean;
  status?: string;
  latestDefinitionVersion?: { version?: number };
  statusDetail?: { status?: string; queryable?: boolean; mainIndex?: { status?: string; queryable?: boolean; definitionVersion?: { version?: number } } }[];
}

export class MongoDBVectorStore<Metadata extends JsonObject = JsonObject, MetadataInput extends JsonObject = Metadata>
implements VectorStore<Metadata, MetadataInput> {
  readonly #database: Database;
  readonly #embedding: EmbeddingModel;
  readonly #model: Readonly<ModelRef>;
  readonly #collection: string;
  readonly #data: Collection<Row>;
  readonly #metadata: Collection<CollectionInfo>;
  readonly #metadataSchema?: z.ZodType<Metadata, MetadataInput>;
  #initializing?: Promise<void>;
  #nativeInitializing?: Promise<unknown>;
  #closed = false;

  constructor(options: MongoDBVectorStoreOptions<Metadata, MetadataInput>) {
    try {
      object(options, "vector store options");
      keys(options, ["database", "embedding", "namespace", "collection", "metadataSchema"]);
      requireSchema(options.metadataSchema, "metadataSchema");
      nonempty(options.collection === undefined ? "default" : options.collection, "collection");
      this.#database = openDatabase(options);
      if (!options.embedding || typeof options.embedding.embedDocuments !== "function" || typeof options.embedding.embedQuery !== "function")
        invalid("embedding must implement embedDocuments and embedQuery");
      object(options.embedding.ref, "embedding model ref");
      keys(options.embedding.ref, ["providerId", "modelId", "connectionId"]);
      nonempty(options.embedding.ref.providerId, "embedding providerId");
      nonempty(options.embedding.ref.modelId, "embedding modelId");
      if (options.embedding.ref.connectionId !== undefined) nonempty(options.embedding.ref.connectionId, "embedding connectionId");
      this.#model = immutable(identity(options.embedding.ref));
    } catch (error) {
      if (TessarError.isInstance(error)) throw new TessarRagError(INVALID_CONFIGURATION, error.message, { cause: error });
      throw error;
    }
    this.#embedding = options.embedding;
    this.#metadataSchema = options.metadataSchema;
    this.#collection = options.collection ?? "default";
    const prefix = this.#database.prefix;
    this.#metadata = options.database.collection<CollectionInfo>(prefix + "tessar_vector_collections");
    this.#data = options.database.collection<Row>(prefix + "tessar_v_" + createHash("sha256").update(this.#collection).digest("hex").slice(0, 40));
  }

  async info(): Promise<VectorCollectionInfo> {
    await this.#init();
    const metadata = await this.#saved();
    return { collection: this.#collection, model: this.#model, dimensions: metadata.dimensions };
  }

  async insert(input: readonly (Content<MetadataInput> | Chunk<MetadataInput>)[]): Promise<string[]> {
    this.#assertOpen();
    const contents = await parseMetadata(contentsInput(input), this.#metadataSchema);
    const tokens = contents.map(filterTokens);
    if (!contents.length) return [];
    this.#assertModel();
    await this.#init();
    this.#assertModel();
    const vectors = vectorsInput(await this.#embedding.embedDocuments(contents), contents.length);
    this.#assertOpen(); this.#assertModel();
    const rows = contents.map((content, index) => ({
      _id: randomUUID(), createdAt: new Date().toISOString(), content: JSON.stringify(content),
      text: content.text, vector: vectors[index]!, filterTokens: tokens[index]!, sequence: 0,
    }));
    await this.#transaction(async session => {
      const metadata = await this.#saved(session);
      const width = vectors[0]!.length;
      if (metadata.dimensions !== null && metadata.dimensions !== width) invalid("Embedding dimensions do not match the collection");
      if (!Number.isSafeInteger(metadata.sequence + rows.length)) invalid("Collection sequence exhausted", "InvalidState");
      // Updating the shared metadata serializes concurrent first inserts and sequence allocation.
      await this.#metadata.updateOne({ _id: this.#collection }, { $set: { dimensions: width }, $inc: { sequence: rows.length } }, { session });
      rows.forEach((row, index) => { row.sequence = metadata.sequence + index + 1; });
      await this.#data.insertMany(rows, { session, ordered: true });
    });
    return rows.map(row => row._id);
  }

  async get(id: string): Promise<VectorRecord<Metadata> | null> {
    this.#assertOpen(); nonempty(id, "record id");
    await this.#init();
    const row = await this.#data.findOne({ _id: id });
    return row ? record<Metadata>(row) : null;
  }

  async list(options: VectorListOptions<Metadata> = {}): Promise<Page<VectorRecord<Metadata>>> {
    this.#assertOpen();
    const { limit, filter } = callOptions(() => {
      object(options, "list options"); keys(options, ["filter", "limit", "cursor"]);
      if (options.cursor !== undefined && typeof options.cursor !== "string") invalid("cursor must be a string");
      return { limit: listLimit(options.limit), filter: options.filter === undefined ? {} : { filterTokens: { $all: predicate(options.filter) } } };
    });
    const after = options.cursor === undefined ? 0 : cursorSequence(options.cursor, this.#collection);
    await this.#init();
    // One extra row tells whether another page exists.
    const rows = await this.#data.find({ ...filter, sequence: { $gt: after } }).sort({ sequence: 1 }).limit(limit + 1).toArray();
    return page(rows, limit, this.#collection);
  }

  async delete(selector: VectorDelete<Metadata>): Promise<number> {
    this.#assertOpen();
    const filter = callOptions(() => {
      object(selector, "delete selector"); keys(selector, ["ids", "filter"]);
      if (Object.hasOwn(selector, "ids") === Object.hasOwn(selector, "filter")) invalid("Delete requires exactly one of ids or filter");
      if (!Object.hasOwn(selector, "ids")) return { filterTokens: { $all: predicate(selector.filter) } };
      if (!Array.isArray(selector.ids) || !selector.ids.length) invalid("Delete IDs must be a nonempty array");
      const ids = Array.from(selector.ids); for (const id of ids) nonempty(id, "record id");
      return { _id: { $in: ids } };
    });
    await this.#init();
    return (await this.#data.deleteMany(filter)).deletedCount;
  }

  async search(query: string, options: VectorSearchOptions<Metadata> = {}): Promise<SearchResult<Metadata>[]> {
    this.#assertOpen(); nonempty(query, "search query");
    const { topK, threshold, tokens } = callOptions(() => {
      object(options, "search options"); keys(options, ["topK", "scoreThreshold", "filter"]);
      const topK = top(options.topK), threshold = options.scoreThreshold;
      if (threshold !== undefined && (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < -1 || threshold > 1))
        invalid("scoreThreshold must be a finite number between -1 and 1");
      return { topK, threshold, tokens: options.filter === undefined ? [] : predicate(options.filter) };
    });
    await this.#init();
    const { dimensions } = await this.#saved();
    if (dimensions === null || !await this.#data.findOne({})) return [];
    await this.#searchIndex(VECTOR_INDEX, "vectorSearch", {
      fields: [
        { type: "vector", path: "vector", numDimensions: dimensions, similarity: "cosine" },
        { type: "filter", path: "filterTokens" },
      ]
    });
    this.#assertModel();
    const [vector] = vectorsInput([await this.#embedding.embedQuery(query)], 1);
    this.#assertOpen(); this.#assertModel();
    if (vector!.length !== dimensions) invalid("Query embedding has different dimensions from the collection");
    // Filtered search ranks the matching subset exactly, like the SQL backends; ANN prefilters can miss matches.
    const approximate = !tokens.length && topK <= MAX_VECTOR_CANDIDATES;
    const results = await this.#scored([
      {
        $vectorSearch: {
          index: VECTOR_INDEX, path: "vector", queryVector: vector, limit: topK,
          ...(approximate
            ? { exact: false, numCandidates: Math.min(MAX_VECTOR_CANDIDATES, topK * VECTOR_CANDIDATE_FACTOR) }
            : { exact: true }),
          ...(tokens.length ? { filter: { $and: tokens.map(value => ({ filterTokens: { $eq: value } })) } } : {})
        }
      },
      { $project: { _id: 1, score: { $meta: "vectorSearchScore" } } },
    ]);
    return results.map(row => ({ ...row, score: Math.max(-1, Math.min(1, 2 * row.score - 1)) }))
      .filter(row => threshold === undefined || row.score >= threshold);
  }

  async searchText(query: string, options: TextSearchOptions<Metadata> = {}): Promise<SearchResult<Metadata>[]> {
    this.#assertOpen(); const { terms, topK, tokens } = textOptions(query, options);
    await this.#init();
    await this.#searchIndex(BM25_INDEX, "search", {
      mappings: {
        dynamic: false, fields: {
          text: BM25_TEXT_MAPPING, filterTokens: { type: "token", normalizer: "none" },
        }
      }
    });
    if (!terms.length) return [];
    return this.#scored([
      {
        $search: {
          index: BM25_INDEX, compound: {
            should: terms.map(term => ({ text: { path: "text", query: term } })), minimumShouldMatch: 1,
            ...(tokens.length ? { filter: tokens.map(value => ({ equals: { path: "filterTokens", value } })) } : {}),
          }
        }
      },
      { $limit: topK }, { $project: { _id: 1, score: { $meta: "searchScore" } } },
    ]);
  }

  async searchNative(query: string, options: TextSearchOptions<Metadata> = {}): Promise<SearchResult<Metadata>[]> {
    this.#assertOpen(); const { terms, topK, tokens } = textOptions(query, options);
    await this.#init();
    if (!this.#nativeInitializing) this.#nativeInitializing = this.#data.createIndex({ text: "text" }, { name: "tessar_native", default_language: "none" })
      .catch(error => { this.#nativeInitializing = undefined; throw error; });
    await this.#nativeInitializing;
    if (!terms.length) return [];
    return this.#scored([
      { $match: { $text: { $search: terms.join(" "), $language: "none" }, ...(tokens.length ? { filterTokens: { $all: tokens } } : {}) } },
      { $project: { _id: 1, score: { $meta: "textScore" } } },
      { $sort: { score: -1, _id: 1 } }, { $limit: topK },
    ]);
  }

  async close(): Promise<void> { this.#closed = true; }

  #assertOpen(): void { if (this.#closed) invalid("Vector store is closed", "InvalidState"); }
  #assertModel(): void {
    if (canonicalJson(identity(this.#embedding.ref)) !== canonicalJson(this.#model))
      invalid("Embedding model identity changed after opening the collection", INVALID_CONFIGURATION);
  }

  async #saved(session?: ClientSession): Promise<CollectionInfo> {
    const metadata = await this.#metadata.findOne({ _id: this.#collection }, { session });
    if (!metadata || metadata.model !== canonicalJson(this.#model)) invalid("Existing collection has a different embedding model", INVALID_CONFIGURATION);
    return metadata;
  }

  async #init(): Promise<void> {
    this.#assertOpen();
    if (!this.#initializing) this.#initializing = (async () => {
      for (const collection of [this.#metadata, this.#data]) {
        try { await this.#database.database.createCollection(collection.collectionName); }
        catch (error) { if (!(error instanceof MongoServerError && error.code === MONGO_ERROR_CODE.NAMESPACE_EXISTS)) throw error; }
      }
      await this.#data.createIndex({ sequence: 1 }, { name: "tessar_sequence", unique: true });
      await this.#metadata.updateOne({ _id: this.#collection }, {
        $setOnInsert: {
          model: canonicalJson(this.#model), dimensions: null, sequence: 0,
        }
      }, { upsert: true });
      await this.#saved();
    })().catch(error => { this.#initializing = undefined; throw error; });
    await this.#initializing;
    this.#assertOpen();
  }

  async #transaction<T>(action: (session: ClientSession) => Promise<T>): Promise<T> {
    this.#assertOpen();
    return transaction(this.#database, async session => {
      this.#assertOpen();
      return action(session);
    });
  }
  async #searchIndex(name: string, type: "search" | "vectorSearch", definition: Document): Promise<void> {
    this.#assertOpen();
    const list = async () => (await this.#data.listSearchIndexes(name).toArray() as SearchIndex[]).find(index => index.name === name);
    let existing = await list();
    if (!existing) {
      try { await this.#data.createSearchIndex({ name, type, definition }); }
      catch (error) { if (!(error instanceof MongoServerError && error.code === MONGO_ERROR_CODE.INDEX_ALREADY_EXISTS)) throw error; }
      existing = await list();
    }
    const actualType = existing?.type ?? (Array.isArray(existing?.latestDefinition?.fields) ? "vectorSearch" : "search");
    if (existing && (actualType !== type || !existing.latestDefinition || canonicalJson(existing.latestDefinition) !== canonicalJson(definition)))
      invalid("Existing MongoDB Search index has an incompatible definition", INVALID_CONFIGURATION);
    if (!existing || existing.queryable !== true || existing.status !== "READY" || existing.statusDetail?.some(detail =>
      detail.status !== "READY" || detail.queryable !== true || !detail.mainIndex || detail.mainIndex.status !== "READY" || detail.mainIndex.queryable !== true
      || (existing.latestDefinitionVersion?.version !== undefined && detail.mainIndex.definitionVersion?.version !== existing.latestDefinitionVersion.version)))
      invalid("MongoDB Search index is not yet ready; retry explicitly after it finishes building", "InvalidState");
  }

  async #scored(pipeline: Document[]): Promise<SearchResult<Metadata>[]> {
    this.#assertOpen();
    const hits = await this.#data.aggregate<{ _id: string; score: number }>(pipeline).toArray();
    if (!hits.length) return [];
    // Search indexes are asynchronous: retrieve original data only from current records.
    const rows = await this.#data.find({ _id: { $in: hits.map(hit => hit._id) } }).toArray();
    const current = new Map(rows.map(row => [row._id, row]));
    return hits.flatMap(hit => {
      const row = current.get(hit._id); if (!row) return [];
      if (typeof hit.score !== "number" || !Number.isFinite(hit.score)) invalid("Search returned a nonfinite score");
      return [{ id: row._id, createdAt: row.createdAt, content: JSON.parse(row.content) as Content<Metadata> | Chunk<Metadata>, score: hit.score }];
    });
  }
}

function identity(ref: Readonly<ModelRef>): ModelRef {
  return { providerId: ref.providerId, modelId: ref.modelId, ...(ref.connectionId === undefined ? {} : { connectionId: ref.connectionId }) };
}
/** A page from up to `limit + 1` rows in sequence order; the extra row only shows that another page exists. */
function page<Metadata extends JsonObject>(rows: readonly Row[], limit: number, collection: string): Page<VectorRecord<Metadata>> {
  const items = rows.slice(0, limit);
  return { items: items.map(row => record<Metadata>(row)), nextCursor: rows.length > limit ? encodeCursor(collection, items.at(-1)!.sequence) : null };
}

function record<Metadata extends JsonObject>(row: Row): VectorRecord<Metadata> {
  return { id: row._id, createdAt: row.createdAt, content: JSON.parse(row.content) as Content<Metadata> | Chunk<Metadata>, vector: row.vector };
}
function textOptions(query: string, options: unknown) {
  const terms = textTerms(query);
  return callOptions(() => {
    object(options, "text search options"); keys(options, ["topK", "filter"]);
    return { terms, topK: top(options.topK), tokens: options.filter === undefined ? [] : predicate(options.filter) };
  });
}
