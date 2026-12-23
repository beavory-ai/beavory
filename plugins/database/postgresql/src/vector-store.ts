import { openDatabase, type Database } from "./database.js";
import { retryTakenNames, transaction } from "./transaction.js";
import { createTextIndex, createVectorIndex, INITIALIZE_LOCK, initializeVectorSchema, quote, type VectorCollection } from "./schema.js";
import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { canonicalJson, immutable, requireSchema, TessarError, type JsonObject, type ModelRef, type Page } from "@tessar/core";
import {
  TessarRagError, type EmbeddingModel, type Content, type Chunk, type VectorStore,
  type VectorCollectionInfo, type VectorRecord, type VectorListOptions, type VectorDelete,
  type VectorSearchOptions, type TextSearchOptions, type SearchResult,
} from "@tessar/rag";
import type { z } from "zod";
import {
  callOptions, contentsInput, cursorSequence, encodeCursor, listLimit, parseMetadata, vectorsInput,
  INVALID_CONFIGURATION, invalid, keys, nonempty, object, predicate, queryText, ragError, top,
} from "./vector-validation.js";
import { DISPOSED } from "./closed.js";
/** pgvector's default `hnsw.ef_search`; its maximum, 1000, equals the largest topK (pgvector src/hnsw.h). */
const PG_DEFAULT_EF_SEARCH = 40;

export interface PostgresqlVectorStoreOptions<Metadata extends JsonObject = JsonObject, MetadataInput extends JsonObject = Metadata> {
  pool: Pool;
  embedding: EmbeddingModel;
  schema?: string;
  collection?: string;
  /** Parses each content's metadata on insert; the store saves and returns the schema's output. */
  metadataSchema?: z.ZodType<Metadata, MetadataInput>;
}

export class PostgresqlVectorStore<Metadata extends JsonObject = JsonObject, MetadataInput extends JsonObject = Metadata>
  implements VectorStore<Metadata, MetadataInput> {
  readonly #db: Database;
  readonly #collection: string;
  readonly #embedding: EmbeddingModel;
  readonly #model: Readonly<ModelRef>;
  /** The data table's plain name, and its quoted one with the schema. */
  readonly #name: string;
  readonly #table: string;
  readonly #collections: string;
  readonly #metadataSchema?: z.ZodType<Metadata, MetadataInput>;
  #vectorSchema = "";
  #initializing?: Promise<void>;
  #bm25Initializing?: Promise<void>;
  #bm25OperatorSchema = "";
  #closed = false;

  constructor(options: PostgresqlVectorStoreOptions<Metadata, MetadataInput>) {
    try {
      object(options, "vector store options");
      keys(options, ["pool", "embedding", "schema", "collection", "metadataSchema"]);
      requireSchema(options.metadataSchema, "metadataSchema");
      this.#db = openDatabase(options);
      nonempty(options.collection === undefined ? "default" : options.collection, "collection");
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
    this.#name = "v_" + createHash("sha256").update(this.#collection).digest("hex").slice(0, 40);
    this.#table = this.#db.table(this.#name);
    this.#collections = this.#db.table("vector_collections");
  }

  async info(): Promise<VectorCollectionInfo> {
    this.#assertOpen();
    await this.#init();
    const dimensions = await this.#transaction(client => this.#dimensions(client));
    return { collection: this.#collection, model: this.#model, dimensions };
  }

  async insert(input: readonly (Content<MetadataInput> | Chunk<MetadataInput>)[]): Promise<string[]> {
    this.#assertOpen();
    const contents = await parseMetadata(contentsInput(input), this.#metadataSchema);
    if (!contents.length) return [];
    this.#assertModel();
    await this.#init();
    const vectors = vectorsInput(await this.#embedding.embedDocuments(contents), contents.length);
    this.#assertOpen();
    this.#assertModel();
    const rows = contents.map((content, index) => ({
      id: randomUUID(), created_at: new Date().toISOString(), content, vector: vectors[index],
    }));
    await retryTakenNames(() => this.#transaction(async client => {
      const dimensions = await this.#dimensions(client);
      const width = vectors[0]!.length;
      if (dimensions !== null && dimensions !== width) invalid("Embedding dimensions do not match the collection");
      if (dimensions === null) {
        await createVectorIndex(client, this.#db, this.#vectors(), width).catch(error => { throw ragError(error); });
        await client.query(`UPDATE ${this.#collections} SET dimensions=$1 WHERE name=$2`, [width, this.#collection]);
      }
      await client.query(`INSERT INTO ${this.#table}(id,created_at,content,vector,embedding)
        SELECT id,created_at,content,vector,vector::text::${this.#vectorSchema}.vector
        FROM ROWS FROM (jsonb_to_recordset($1::jsonb) AS (id text,created_at text,content jsonb,vector jsonb)) WITH ORDINALITY AS r
        ORDER BY ordinality`, [JSON.stringify(rows)]);
    }, true));
    return rows.map(row => row.id);
  }

  async get(id: string): Promise<VectorRecord<Metadata> | null> {
    this.#assertOpen();
    nonempty(id, "record id");
    await this.#init();
    return this.#transaction(async client => {
      const result = await client.query(`SELECT id,created_at,content,vector FROM ${this.#table} WHERE id=$1`, [id]);
      return result.rows[0] ? record<Metadata>(result.rows[0]) : null;
    });
  }

  async list(options: VectorListOptions<Metadata> = {}): Promise<Page<VectorRecord<Metadata>>> {
    this.#assertOpen();
    const { limit, where } = callOptions(() => {
      object(options, "list options");
      keys(options, ["filter", "limit", "cursor"]);
      if (options.cursor !== undefined && typeof options.cursor !== "string") invalid("cursor must be a string");
      return { limit: listLimit(options.limit), where: options.filter === undefined ? { sql: "true", values: [] } : predicate(options.filter) };
    });
    const after = options.cursor === undefined ? 0 : cursorSequence(options.cursor, this.#collection);
    await this.#init();
    // One extra row tells whether another page exists.
    const rows = await this.#transaction(async client => (await client.query(`SELECT sequence,id,created_at,content,vector FROM ${this.#table}
      WHERE ${where.sql} AND sequence>$${where.values.length + 1} ORDER BY sequence LIMIT $${where.values.length + 2}`,
      [...where.values, after, limit + 1])).rows);
    return page(rows, limit, this.#collection);
  }

  async search(query: string, options: VectorSearchOptions<Metadata> = {}): Promise<SearchResult<Metadata>[]> {
    this.#assertOpen();
    queryText(query, "search query");
    const { topK, threshold, where } = callOptions(() => {
      object(options, "search options");
      keys(options, ["topK", "scoreThreshold", "filter"]);
      const topK = top(options.topK), threshold = options.scoreThreshold;
      if (threshold !== undefined && (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < -1 || threshold > 1))
        invalid("scoreThreshold must be a finite number between -1 and 1");
      return { topK, threshold, where: options.filter === undefined ? undefined : predicate(options.filter, 2) };
    });
    await this.#init();
    const dimensions = await this.#transaction(async client => {
      const dimensions = await this.#dimensions(client);
      if (dimensions === null) return null;
      return (await client.query(`SELECT 1 AS present FROM ${this.#table} LIMIT 1`)).rows.length ? dimensions : null;
    });
    if (dimensions === null) return [];
    this.#assertModel();
    const [vector] = vectorsInput([await this.#embedding.embedQuery(query)], 1);
    this.#assertOpen();
    this.#assertModel();
    if (vector!.length !== dimensions) invalid("Query embedding has different dimensions from the collection");
    return this.#transaction(async client => {
      // HNSW returns at most ef_search rows; raise it for this transaction only so the index yields topK, never
      // lowering a higher server or session value. Unset (library not loaded yet) reads NULL, which GREATEST skips.
      if (!where) await client.query(`SELECT set_config('hnsw.ef_search',
        GREATEST($1::int, NULLIF(current_setting('hnsw.ef_search', true), '')::int)::text, true)`, [String(Math.max(topK, PG_DEFAULT_EF_SEARCH))]);
      const distance = `embedding OPERATOR(${this.#vectorSchema}.<=>) $1::${this.#vectorSchema}.vector`;
      // Materialization forces exact ranking of the filtered subset before topK.
      const prefix = where ? `WITH matched AS MATERIALIZED (SELECT * FROM ${this.#table} WHERE ${where.sql})` : "";
      const limit = `$${(where?.values.length ?? 0) + 2}`;
      const sql = where
        ? `${prefix} SELECT id,created_at,content,1-(${distance}) AS score FROM matched ORDER BY ${distance},sequence LIMIT ${limit}`
        : `SELECT id,created_at,content,1-distance AS score FROM (
            SELECT id,created_at,content,sequence,${distance} AS distance FROM ${this.#table}
            ORDER BY ${distance} LIMIT ${limit}
          ) AS nearest ORDER BY distance,sequence`;
      const result = await client.query(sql,
        [JSON.stringify(vector), ...(where?.values ?? []), topK]);
      return result.rows.map(row => {
        if (typeof row.score !== "number" || !Number.isFinite(row.score)) invalid("Vector search returned a nonfinite similarity score");
        return { ...scored<Metadata>(row), score: Math.max(-1, Math.min(1, row.score)) };
      }).filter(row => threshold === undefined || row.score >= threshold);
    });
  }

  async searchText(query: string, options: TextSearchOptions<Metadata> = {}): Promise<SearchResult<Metadata>[]> {
    this.#assertOpen();
    const { topK, where } = textOptions(query, options);
    await this.#init();
    if (!this.#bm25Initializing) this.#bm25Initializing = retryTakenNames(() => this.#transaction(async client => {
      const extension = await client.query("SELECT 1 FROM pg_extension WHERE extname='pg_search'");
      if (!extension.rows.length) invalid("searchText requires the pg_search extension", INVALID_CONFIGURATION);
      const operator = await client.query(`SELECT n.nspname AS schema FROM pg_operator o
        JOIN pg_namespace n ON n.oid=o.oprnamespace
        JOIN pg_depend d ON d.classid='pg_operator'::regclass AND d.objid=o.oid AND d.deptype='e'
        JOIN pg_extension e ON e.oid=d.refobjid
        WHERE e.extname='pg_search' AND o.oprname='|||' LIMIT 1`);
      if (!operator.rows.length) invalid("pg_search must provide its text match disjunction operator", INVALID_CONFIGURATION);
      this.#bm25OperatorSchema = quote(operator.rows[0].schema);
      await createTextIndex(client, this.#db, this.#vectors()).catch(error => { throw ragError(error); });
    }, true)).catch(error => { this.#bm25Initializing = undefined; throw error; });
    await this.#bm25Initializing;
    return this.#transaction(async client => (await client.query(`SELECT id,created_at,content,pdb.score(sequence) AS score
      FROM ${this.#table} WHERE search_text OPERATOR(${this.#bm25OperatorSchema}.|||) $1::text AND ${where.sql}
      ORDER BY score DESC,sequence LIMIT $${where.values.length + 2}`, [query, ...where.values, topK])).rows.map(row => scored<Metadata>(row)));
  }

  async searchNative(query: string, options: TextSearchOptions<Metadata> = {}): Promise<SearchResult<Metadata>[]> {
    this.#assertOpen();
    const { topK, where } = textOptions(query, options);
    await this.#init();
    return this.#transaction(async client => (await client.query(`WITH terms AS (
      SELECT to_tsquery('simple'::regconfig,string_agg(quote_literal(lexeme),' | ')) AS query
      FROM unnest(tsvector_to_array(to_tsvector('simple'::regconfig,$1))) AS t(lexeme)
    ) SELECT id,created_at,content,ts_rank(to_tsvector('simple'::regconfig,search_text),terms.query) AS score
      FROM ${this.#table} CROSS JOIN terms
      WHERE to_tsvector('simple'::regconfig,search_text) @@ terms.query AND ${where.sql}
      ORDER BY score DESC,sequence LIMIT $${where.values.length + 2}`, [query, ...where.values, topK])).rows.map(row => scored<Metadata>(row)));
  }

  async delete(selector: VectorDelete<Metadata>): Promise<number> {
    this.#assertOpen();
    const where = callOptions(() => {
      object(selector, "delete selector");
      keys(selector, ["ids", "filter"]);
      if (Object.hasOwn(selector, "ids") === Object.hasOwn(selector, "filter")) invalid("Delete requires exactly one of ids or filter");
      if (!Object.hasOwn(selector, "ids")) return predicate(selector.filter);
      if (!Array.isArray(selector.ids) || !selector.ids.length) invalid("Delete IDs must be a nonempty array");
      const ids = Array.from(selector.ids);
      for (const id of ids) nonempty(id, "record id");
      return { sql: "id=ANY($1::text[])", values: [ids] };
    });
    await this.#init();
    return this.#transaction(async client => (await client.query(`DELETE FROM ${this.#table} WHERE ${where.sql}`, where.values)).rowCount ?? 0, true);
  }

  async close(): Promise<void> { this.#closed = true; }

  #assertOpen(): void { if (this.#closed) invalid("Vector store is closed", DISPOSED); }

  #assertModel(): void {
    if (canonicalJson(identity(this.#embedding.ref)) !== canonicalJson(this.#model))
      invalid("Embedding model identity changed after opening the collection", INVALID_CONFIGURATION);
  }

  async #dimensions(client: PoolClient): Promise<number | null> {
    const result = await client.query(`SELECT dimensions FROM ${this.#collections} WHERE name=$1`, [this.#collection]);
    return result.rows[0]?.dimensions ?? null;
  }

  async #init(): Promise<void> {
    this.#assertOpen();
    if (!this.#initializing) {
      this.#initializing = retryTakenNames(() => this.#transaction(async client => {
        const extension = await client.query("SELECT n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='vector'");
        if (!extension.rows.length) invalid("PostgreSQL vector store requires the vector extension", INVALID_CONFIGURATION);
        this.#vectorSchema = quote(extension.rows[0].schema);
        // Schema, then claim the name, then compare: all in one transaction, so a model mismatch rolls back and
        // leaves no tables, row or indexes behind for a collection this store does not own.
        await initializeVectorSchema(client, this.#db, this.#vectors()).catch(error => { throw ragError(error); });
        await client.query(`INSERT INTO ${this.#collections}(name,model) VALUES($1,$2::jsonb) ON CONFLICT(name) DO NOTHING`, [this.#collection, canonicalJson(this.#model)]);
        const saved = await client.query(`SELECT model,dimensions FROM ${this.#collections} WHERE name=$1`, [this.#collection]);
        if (canonicalJson(saved.rows[0]?.model) !== canonicalJson(this.#model)) invalid("Existing collection has a different embedding model", INVALID_CONFIGURATION);
      }, true, true)).catch(error => { this.#initializing = undefined; throw error; });
    }
    await this.#initializing;
    this.#assertOpen();
  }

  #vectors(): VectorCollection {
    return { collection: this.#collection, table: this.#name, vectorSchema: this.#vectorSchema };
  }

  async #transaction<T>(action: (client: PoolClient) => Promise<T>, lock = false, initialize = false): Promise<T> {
    this.#assertOpen();
    // Every storage kind and collection creates the schema under one lock; writes lock only their collection.
    return transaction(this.#db, client => {
      this.#assertOpen();
      return action(client);
    }, lock || initialize ? [
      ...(initialize ? [INITIALIZE_LOCK] : []),
      ...(lock ? ["vector:" + this.#collection] : []),
    ] : undefined);
  }
}

function identity(ref: Readonly<ModelRef>): ModelRef {
  return { providerId: ref.providerId, modelId: ref.modelId, ...(ref.connectionId === undefined ? {} : { connectionId: ref.connectionId }) };
}
/** A page from up to `limit + 1` rows in sequence order; the extra row only shows that another page exists. */
function page<Metadata extends JsonObject>(rows: readonly Record<string, unknown>[], limit: number, collection: string): Page<VectorRecord<Metadata>> {
  const items = rows.slice(0, limit);
  return { items: items.map(row => record<Metadata>(row)), nextCursor: rows.length > limit ? encodeCursor(collection, Number(items.at(-1)!.sequence)) : null };
}

function record<Metadata extends JsonObject>(row: Record<string, unknown>): VectorRecord<Metadata> {
  return { id: row.id as string, createdAt: row.created_at as string, content: row.content as Content<Metadata> | Chunk<Metadata>, vector: row.vector as number[] };
}
function scored<Metadata extends JsonObject>(row: Record<string, unknown>): SearchResult<Metadata> {
  return { id: row.id as string, createdAt: row.created_at as string, content: row.content as Content<Metadata> | Chunk<Metadata>, score: row.score as number };
}
function textOptions(query: string, options: unknown) {
  queryText(query, "text query");
  return callOptions(() => {
    object(options, "text search options");
    keys(options, ["topK", "filter"]);
    return { topK: top(options.topK), where: options.filter === undefined ? { sql: "true", values: [] } : predicate(options.filter, 2) };
  });
}
