import type { z } from "zod";
import { fail, requireId } from "../errors.js";
import { assertStorableJson, immutable, randomIds, systemClock, type JsonValue } from "../helpers/json.js";
import { checkStorable, DATA_TARGET, parseData, requireSchema } from "../helpers/schema-data.js";
import { normalizeScope } from "./scope.js";
import type { Page, PageOptions, Scope, StateQuery } from "./schema.js";

const REGISTRATION_CONFLICT = "RegistrationConflict";
const SCHEMA_NOT_REPARSABLE =
  "The record schema's output must parse again as its input";

/** Independent JSON data, outside conversation history and checkpoint rollback. */
export interface StoredRecord<T = JsonValue> {
  readonly id: string;
  readonly namespace: string;
  readonly scope: Scope;
  readonly data: T;
  readonly createdAt: string;
}
export interface AppendRecordOptions {
  id?: string;
  namespace: string;
  scope?: Scope;
  data: JsonValue;
}
export interface RecordsQuery extends StateQuery, PageOptions {
  namespace: string;
}
/** The untyped backend port (`StorageBackend.records`); developers use the typed `Records` facade. */
export interface RecordStore {
  append(options: AppendRecordOptions): Promise<StoredRecord>;
  get(namespace: string, id: string, query?: StateQuery): Promise<StoredRecord | null>;
  list(query: RecordsQuery): Promise<Page<StoredRecord>>;
}

/** Independent records of one namespace, typed by a schema: writers pass `z.input`, readers get `z.output`, and the output is what is stored. */
export interface RecordDefinition<S extends z.ZodType = z.ZodType> {
  readonly namespace: string;
  readonly schema: S;
}
export interface AppendTypedRecordOptions<S extends z.ZodType> {
  id?: string;
  scope?: Scope;
  data: z.input<S>;
}
/** Typed independent records: definitions are registered first, append parses the data, reads parse each stored row again. */
export interface Records {
  /** Registers a definition; another schema for a registered namespace is `RegistrationConflict`. */
  define<S extends z.ZodType>(definition: RecordDefinition<S>): RecordDefinition<S>;
  /** The registered definition of a namespace. */
  definition(namespace: string): RecordDefinition | undefined;
  append<S extends z.ZodType>(
    definition: RecordDefinition<S>,
    options: AppendTypedRecordOptions<S>,
  ): Promise<StoredRecord<z.output<S>>>;
  get<S extends z.ZodType>(
    definition: RecordDefinition<S>,
    id: string,
    query?: StateQuery,
  ): Promise<StoredRecord<z.output<S>> | null>;
  list<S extends z.ZodType>(
    definition: RecordDefinition<S>,
    query?: StateQuery & PageOptions,
  ): Promise<Page<StoredRecord<z.output<S>>>>;
}

export function defineRecord<S extends z.ZodType>(definition: RecordDefinition<S>): RecordDefinition<S> {
  requireId(definition.namespace, "record namespace");
  // A definition needs a schema, so a missing one is checked like any other non-schema value.
  requireSchema(definition.schema ?? null, "record schema");
  return Object.freeze({ namespace: definition.namespace, schema: definition.schema });
}

/** @internal Parses record data with its schema; a mismatch fails InvalidData naming the namespace and, for a stored row, its id. */
export function parseRecord<S extends z.ZodType>(
  definition: RecordDefinition<S>,
  value: unknown,
  id?: string,
): z.output<S> {
  return immutable(
    parseData(definition.schema, value, DATA_TARGET.RECORD, {
      namespace: definition.namespace,
      ...(id === undefined ? {} : { id }),
    }),
  ) as z.output<S>;
}

/** @internal Where registered record definitions are kept, by namespace. */
export interface RecordRegistry {
  find(namespace: string): RecordDefinition | undefined;
  /** Claims the namespace for this registry's owner; a no-op when the owner already holds it. */
  add(definition: RecordDefinition): void;
}
/** @internal Claims a definition for the registry's owner; another schema for a registered namespace is RegistrationConflict. */
export function registerRecord<S extends z.ZodType>(
  registry: RecordRegistry,
  definition: RecordDefinition<S>,
): RecordDefinition<S> {
  requireId(definition.namespace, "record namespace");
  const existing = registry.find(definition.namespace);
  if (existing && existing.schema !== definition.schema)
    fail(REGISTRATION_CONFLICT, "Record namespace already defined with another schema");
  // Each owner keeps its own claim, so the namespace stays registered when another owner detaches.
  registry.add(definition);
  return definition;
}
/** @internal A registry of one owner, kept in a Map. */
export function recordMap(definitions = new Map<string, RecordDefinition>()): RecordRegistry & {
  values(): Iterable<RecordDefinition>;
} {
  return {
    find: (namespace) => definitions.get(namespace),
    add: (definition) => {
      if (!definitions.has(definition.namespace)) definitions.set(definition.namespace, definition);
    },
    values: () => definitions.values(),
  };
}

/** @internal Typed records over a port, with definitions kept by `registry`. */
export function recordAccess(port: () => RecordStore, registry: RecordRegistry): Records {
  const requireRegistered = (definition: RecordDefinition) => {
    if (registry.find(definition.namespace)?.schema !== definition.schema)
      fail(REGISTRATION_CONFLICT, "Record not registered");
  };
  const read = <S extends z.ZodType>(definition: RecordDefinition<S>, row: StoredRecord) =>
    immutable({ ...row, data: parseRecord(definition, row.data, row.id) }) as StoredRecord<z.output<S>>;
  return {
    define: (definition) => registerRecord(registry, definition),
    definition: (namespace) => registry.find(namespace),
    async append(definition, options) {
      requireRegistered(definition);
      const data = parseRecord(definition, options.data);
      // Stored rows are parsed again on every read, so the schema must accept its own output.
      if (!definition.schema.safeParse(data).success)
        fail("InvalidConfiguration", SCHEMA_NOT_REPARSABLE);
      return (await port().append({
        id: options.id,
        namespace: definition.namespace,
        scope: options.scope,
        data: data as JsonValue,
      })) as StoredRecord<never>;
    },
    async get(definition, id, query) {
      requireRegistered(definition);
      const row = await port().get(definition.namespace, id, query);
      return row && read(definition, row);
    },
    async list(definition, query = {}) {
      requireRegistered(definition);
      const page = await port().list({ ...query, namespace: definition.namespace });
      return { ...page, items: page.items.map((row) => read(definition, row)) };
    },
  };
}

/** Typed records over a backend's record port, outside a Controller; register each definition with `define`. */
export function createRecords(port: RecordStore): Records {
  return recordAccess(() => port, recordMap());
}

/** Shared validation and identity generation for storage implementors. */
export function prepareStoredRecord(
  options: AppendRecordOptions,
  createdAt = systemClock.now(),
): StoredRecord {
  requireId(options.namespace, "record namespace");
  checkStorable(options.data, DATA_TARGET.RECORD, { namespace: options.namespace });
  const id = requireId(options.id ?? randomIds.next("record"), "record id");
  const scope = normalizeScope(options.scope);
  const record = { id, namespace: options.namespace, scope, data: options.data, createdAt };
  assertStorableJson(record);
  return immutable(record);
}
