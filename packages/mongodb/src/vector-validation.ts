import { canonicalJson, DATA_TARGET, hasUnstorableText, immutable, parseDataAsync, BeavoryError, type DataTarget, type JsonObject } from "@beavory/core";
import { BeavoryRagError, type Content, type Chunk } from "@beavory/rag";
import type { z } from "zod";

const INVALID_DATA = "InvalidData";
export const INVALID_CONFIGURATION = "InvalidConfiguration";
/** Records per `list` page when the call gives no `limit`. */
const DEFAULT_LIST_LIMIT = 50;
/** Most records one `list` page may hold. */
const MAX_LIST_LIMIT = 200;
/** Results a search or text search returns when topK is omitted. */
const DEFAULT_TOP_K = 5;
/** Most results one search may return, on every backend. */
const MAX_TOP_K = 1000;
/** Most UTF-8 bytes of one filter token, `canonicalJson([scope, key, value])`: MongoDB Search's indexed term limit, kept on every backend. */
const MAX_FILTER_TOKEN_BYTES = 32766;
// MongoDB Vector Search numDimensions must be at most 8192: https://www.mongodb.com/docs/vector-search/indexes/vector-search-type/.
const MAX_DIMENSIONS = 8192;
const UNSTORABLE_ISSUE = "value: expected text without U+0000 or lone surrogates";
const FILTER_TOKEN_ISSUE = `value: expected a filter token of at most ${MAX_FILTER_TOKEN_BYTES} UTF-8 bytes`;
/** The issue for schema output that is not an object, in core's issue format. */
const OBJECT_OUTPUT_ISSUE = "result: expected object";

export function invalid(message: string, code = INVALID_DATA): never {
  throw new BeavoryRagError(code, message);
}

/** InvalidData naming the target and a fixed issue, never the value. */
function invalidData(target: DataTarget, issue: string, details?: Record<string, unknown>): never {
  throw new BeavoryRagError(INVALID_DATA, `${target} does not match its schema: ${issue}`, { details: { target, issues: [issue], ...details } });
}

/** Runs checks of call options: what they reject is a malformed option, so InvalidData becomes InvalidConfiguration. */
export function callOptions<T>(check: () => T): T {
  try { return check(); }
  catch (error) {
    if (BeavoryRagError.isInstance(error) && error.code === INVALID_DATA)
      throw new BeavoryRagError(INVALID_CONFIGURATION, error.message, { cause: error, details: error.details });
    throw error;
  }
}

export function object(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    invalid(label + " must be a plain object");
}

export function keys(value: object, allowed: readonly string[]): void {
  if (Reflect.ownKeys(value).some(key => typeof key !== "string" || !allowed.includes(key)))
    invalid("Unexpected input field");
}

export function nonempty(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) invalid(label + " must be a nonempty string");
}

function integer(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function snapshot<T>(value: T): T {
  return rag(() => immutable(value) as T);
}

function rag<T>(action: () => T): T {
  try { return action(); }
  catch (error) { throw ragError(error); }
}

/** A core validation error as a BeavoryRagError; other errors unchanged. */
export function ragError(error: unknown): unknown {
  if (BeavoryError.isInstance(error) && error.constructor === BeavoryError)
    return new BeavoryRagError(error.code, error.message, { cause: error, details: error.details });
  return error;
}

export function contentsInput(value: unknown): readonly (Content | Chunk)[] {
  if (!Array.isArray(value)) invalid("Contents must be an array");
  const contents = snapshot(value);
  for (const [index, content] of contents.entries()) {
    object(content, "content");
    keys(content, ["text", "format", "source", "metadata", "position"]);
    if (typeof content.text !== "string" || !["text", "markdown"].includes(content.format as string))
      invalid("Content requires text and format text/markdown");
    object(content.metadata, "content metadata");
    if (content.source !== undefined) source(content.source);
    if (content.position !== undefined) {
      object(content.position, "chunk position");
      keys(content.position, ["contentIndex", "start", "end"]);
      const { contentIndex, start, end } = content.position;
      if (!integer(contentIndex, 0) || !integer(start, 0) || !integer(end, 0)
        || end < start || end - start !== content.text.length)
        invalid("Chunk position requires nonnegative integers and offsets matching text length");
    }
    if (hasUnstorableText(content.text) || hasUnstorableText(content.source ?? null))
      invalidData(DATA_TARGET.INPUT, UNSTORABLE_ISSUE, { index });
    for (const [key, item] of Object.entries(content.source ?? {}))
      if (!filterTokenFits("source", key, item)) invalidData(DATA_TARGET.INPUT, FILTER_TOKEN_ISSUE, { index });
    storableMetadata(content.metadata, index);
  }
  return contents as readonly (Content | Chunk)[];
}

/** Metadata every backend stores and filters: no U+0000 or lone surrogates, and top-level scalars that fit a filter token. */
function storableMetadata(metadata: Record<string, unknown>, index: number): void {
  if (hasUnstorableText(metadata)) invalidData(DATA_TARGET.METADATA, UNSTORABLE_ISSUE, { index });
  for (const [key, item] of Object.entries(metadata))
    if ((item === null || typeof item !== "object") && !filterTokenFits("metadata", key, item))
      invalidData(DATA_TARGET.METADATA, FILTER_TOKEN_ISSUE, { index });
}

/** A filter key and value no store could hold never match: reject them as a malformed option, the same on every backend. */
function filterable(scope: string, key: string, value: unknown): void {
  if (hasUnstorableText(key) || hasUnstorableText(value)) invalid("Filters must not contain U+0000 or lone surrogates");
  if (!filterTokenFits(scope, key, value)) invalid(`Filter value exceeds the ${MAX_FILTER_TOKEN_BYTES}-byte filter token limit`);
}

function filterTokenFits(scope: string, key: string, value: unknown): boolean {
  return Buffer.byteLength(canonicalJson([scope, key, value]), "utf8") <= MAX_FILTER_TOKEN_BYTES;
}

/** A search query: a nonempty string without U+0000 or lone surrogates, else InvalidData. */
export function queryText(value: unknown, label: string): string {
  nonempty(value, label);
  if (hasUnstorableText(value)) invalidData(DATA_TARGET.INPUT, UNSTORABLE_ISSUE);
  return value;
}

/** Contents with metadata replaced by the schema's output (async schemas allowed); bad metadata is InvalidData with the content `index` and issue paths. */
export async function parseMetadata(contents: readonly (Content | Chunk)[], schema: z.ZodType | undefined): Promise<readonly (Content | Chunk)[]> {
  if (!schema) return contents;
  const parsed: (Content | Chunk)[] = [];
  for (const [index, content] of contents.entries()) {
    const metadata: unknown = await parseDataAsync(schema, content.metadata, DATA_TARGET.METADATA, { index })
      .catch(error => { throw ragError(error); });
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
      throw new BeavoryRagError(INVALID_DATA, `${DATA_TARGET.METADATA} does not match its schema: ${OBJECT_OUTPUT_ISSUE}`,
        { details: { target: DATA_TARGET.METADATA, issues: [OBJECT_OUTPUT_ISSUE], index } });
    storableMetadata(metadata as JsonObject, index);
    parsed.push({ ...content, metadata: metadata as JsonObject });
  }
  return parsed;
}

export function listLimit(value: unknown): number {
  const limit = value === undefined ? DEFAULT_LIST_LIMIT : value;
  if (!integer(limit, 1) || limit > MAX_LIST_LIMIT) invalid(`limit must be an integer from 1 to ${MAX_LIST_LIMIT}`);
  return limit;
}

export function top(value: unknown): number {
  const topK = value === undefined ? DEFAULT_TOP_K : value;
  if (typeof topK !== "number" || !Number.isSafeInteger(topK) || topK <= 0 || topK > MAX_TOP_K)
    invalid(`topK must be a positive safe integer of at most ${MAX_TOP_K}`);
  return topK;
}

/** An opaque `list` cursor: the collection and the last listed sequence, so the next page starts after it whatever was written in between. */
export function encodeCursor(collection: string, sequence: number): string {
  return Buffer.from(JSON.stringify([collection, sequence])).toString("base64url");
}

/** The sequence a cursor continues after; InvalidData unless this collection returned it. */
export function cursorSequence(cursor: string, collection: string): number {
  let decoded: unknown;
  try { decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { /* reported below */ }
  const [owner, sequence] = Array.isArray(decoded) && decoded.length === 2 ? decoded : [];
  if (owner !== collection || !integer(sequence, 1) || encodeCursor(collection, sequence) !== cursor)
    invalid("cursor is not a nextCursor from this collection");
  return sequence;
}

export function vectorsInput(value: unknown, count: number): number[][] {
  const vectors = snapshot(value);
  if (!Array.isArray(vectors) || vectors.length !== count)
    invalid("Embedding must return exactly one vector per content");
  const dimensions = Array.isArray(vectors[0]) ? vectors[0].length : 0;
  if (!dimensions) invalid("Embedding vectors must not be empty");
  if (dimensions > MAX_DIMENSIONS) invalid(`Embedding vectors must have at most ${MAX_DIMENSIONS} dimensions`);
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== dimensions
      || !Array.from(vector).every(number => typeof number === "number" && Number.isFinite(number))
      || !vector.some(number => number !== 0))
      invalid("Embedding vectors must have equal dimensions, finite numbers and nonzero direction");
    let squaredNorm = 0;
    for (const number of vector) {
      const value = Math.fround(number);
      squaredNorm = Math.fround(squaredNorm + Math.fround(value * value));
    }
    if (!Number.isFinite(squaredNorm) || squaredNorm < 2 ** -126)
      invalid("Embedding vector magnitude is outside the safe float32 cosine range");
  }
  return vectors;
}

function source(value: unknown): asserts value is { uri?: string; page?: number } {
  object(value, "source");
  keys(value, ["uri", "page"]);
  if (value.uri !== undefined && typeof value.uri !== "string") invalid("Source URI must be a string");
  if (value.page !== undefined && !integer(value.page, 1)) invalid("Source page must be a positive integer");
}

/** Filter tokens a record must all hold for a filter option; a malformed filter is InvalidConfiguration. */
export function predicate(value: unknown): string[] {
  return callOptions(() => conditions(value));
}

function conditions(value: unknown): string[] {
  object(value, "filter");
  keys(value, ["source", "metadata"]);
  const filter = snapshot(value);
  const conditions: string[] = [];
  if (filter.source !== undefined) {
    source(filter.source);
    for (const [key, value] of Object.entries(filter.source)) filterable("source", key, value);
    if (filter.source.uri !== undefined) {
      conditions.push(token("source", "uri", filter.source.uri));
    }
    if (filter.source.page !== undefined) {
      conditions.push(token("source", "page", filter.source.page));
    }
    if (!Object.keys(filter.source).length) invalid("Source filter must not be empty");
  }
  if (filter.metadata !== undefined) {
    object(filter.metadata, "metadata filter");
    if (!Object.keys(filter.metadata).length) invalid("Metadata filter must not be empty");
    for (const [key, expected] of Object.entries(filter.metadata)) {
      if (expected !== null && !["string", "number", "boolean"].includes(typeof expected))
        invalid("Metadata filters require scalar JSON values");
      filterable("metadata", key, expected);
      conditions.push(token("metadata", key, expected));
    }
  }
  if (!conditions.length) invalid("Filter must contain at least one condition");
  return conditions;
}

export function filterTokens(content: Content | Chunk): string[] {
  const result: string[] = [];
  for (const [key, value] of Object.entries(content.source ?? {})) result.push(token("source", key, value));
  for (const [key, value] of Object.entries(content.metadata)) {
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) result.push(token("metadata", key, value));
  }
  return result;
}

function token(scope: string, key: string, value: unknown): string {
  const result = canonicalJson([scope, key, value]);
  // MongoDB Search exact tokens must fit the native 32766-byte indexed term limit.
  if (Buffer.byteLength(result, "utf8") > MAX_FILTER_TOKEN_BYTES) invalid("Filter token exceeds MongoDB Search's 32766-byte term limit");
  return result;
}

export function textTerms(query: unknown): string[] {
  return queryText(query, "text query").match(/[\p{L}\p{N}_]+/gu) ?? [];
}
