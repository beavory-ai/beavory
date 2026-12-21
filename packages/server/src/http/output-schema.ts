import { z } from "zod";
import { echo } from "./echo.js";

export const MAX_OUTPUT_SCHEMA_BYTES = 65536;
export const MAX_OUTPUT_SCHEMA_DEPTH = 32;
export const MAX_OUTPUT_SCHEMA_ENUM_VALUES = 1000;
const REF_KEY = "$ref";
const DEFINITIONS_KEY = "$defs";
const REF_PREFIX = "#/" + DEFINITIONS_KEY + "/";
// The only `$schema` accepted: Zod reads `$defs` only for draft 2020-12, the draft it assumes without one.
const SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";
const TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"];
const NULL_TYPE = "null";
const encoder = new TextEncoder();
const ANY_OF_KEY = "anyOf";
const ENUM_KEY = "enum";
const CONST_KEY = "const";
// A value set is an enum, or an anyOf whose branches are all `{ const }` with these keywords at most, as z.toJSONSchema() writes a union of literals.
const VALUE_SET_BRANCH_KEYS = [CONST_KEY, "type", "description"];
// Zod turns an anyOf beside other keywords into an intersection, which runs both sides over the whole answer.
const ANY_OF_SIBLINGS = [ANY_OF_KEY, "description", "title"];
// Root-only keywords: a nullable root from z.toJSONSchema() carries them beside its anyOf.
const ROOT_KEYWORDS = ["$schema", DEFINITIONS_KEY];
/** Zod node types the subset converts to, each checked in time linear in the answer. */
const CONVERTED_TYPES = new Set(["object", "array", "string", "number", "boolean", "null", "enum", "literal", "optional", "nullable", "union", "any", "unknown", "never"]);
const UNION_TYPE = "union";
const LITERAL_TYPE = "literal";
// Zod's object parse ignores an own "__proto__" key: the provider would be told it is required and the output would drop it.
const PROTO_KEY = "__proto__";

type JsonSchemaObject = Record<string, unknown>;
/** A value's size in JSON bytes and its nesting depth, with every `$ref` replaced by its target. */
interface Expanded { bytes: number; depth: number }
const isObject = (value: unknown): value is JsonSchemaObject => !!value && typeof value === "object" && !Array.isArray(value);
const isScalar = (value: unknown) => value === null || ["string", "number", "boolean"].includes(typeof value);
const isCount = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;
const isType = (value: unknown) => typeof value === "string" && TYPES.includes(value);
const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
const where = (path: string) => path ? "at " + path : "at the root";
const pointer = (key: string) => "/" + echo(key.replace(/~/g, "~0").replace(/\//g, "~1"));
// Branches Zod would try one by one keep every failed branch's issues, so only `[schema, { type: "null" }]` is allowed.
const isNullBranch = (value: unknown) => isObject(value) && value.type === NULL_TYPE && Object.keys(value).every(key => key === "type" || key === "description");
const isValueSetBranch = (value: unknown) => isObject(value) && Object.hasOwn(value, CONST_KEY) && Object.keys(value).every(key => VALUE_SET_BRANCH_KEYS.includes(key));
const isValueSetSize = (value: unknown) => Array.isArray(value) && value.length > 0 && value.length <= MAX_OUTPUT_SCHEMA_ENUM_VALUES;
const TYPE_CHECKS: Record<string, (value: unknown) => boolean> = {
  string: value => typeof value === "string", number: value => typeof value === "number", integer: Number.isInteger,
  boolean: value => typeof value === "boolean", [NULL_TYPE]: value => value === null,
};

/**
 * Keywords of the structured-output subset whose value is not a schema, with the check and what it expects.
 * A `[name, "null"]` type makes Zod convert the schema once per entry, but its `null` branch converts no subschema.
 */
const VALUE_KEYWORDS: Record<string, [check: (value: unknown) => boolean, expected: string]> = {
  type: [value => isType(value) ||
    (Array.isArray(value) && value.length === 2 && isType(value[0]) && value[0] !== NULL_TYPE && value[1] === NULL_TYPE), 'a type name or [name, "null"]'],
  required: [value => Array.isArray(value) && value.every(item => typeof item === "string" && item !== PROTO_KEY), `an array of strings other than "${PROTO_KEY}"`],
  // Compiled to one membership check (see compileValueSets): Zod's own conversion of a non-string enum is a union of literals.
  [ENUM_KEY]: [value => isValueSetSize(value) && (value as unknown[]).every(isScalar), `1 to ${MAX_OUTPUT_SCHEMA_ENUM_VALUES} JSON scalars`],
  const: [isScalar, "a JSON scalar"],
  description: [value => typeof value === "string", "a string"],
  title: [value => typeof value === "string", "a string"],
  format: [value => typeof value === "string", "a string"],
  minimum: [Number.isFinite, "a number"],
  maximum: [Number.isFinite, "a number"],
  exclusiveMinimum: [Number.isFinite, "a number"],
  exclusiveMaximum: [Number.isFinite, "a number"],
  multipleOf: [value => Number.isFinite(value) && (value as number) > 0, "a positive number"],
  minLength: [isCount, "a non-negative integer"],
  maxLength: [isCount, "a non-negative integer"],
  minItems: [isCount, "a non-negative integer"],
  maxItems: [isCount, "a non-negative integer"],
};

/**
 * The request's `outputJsonSchema` as the Zod schema core's `outputSchema` takes. Throws an Error whose message says
 * what is wrong; the caller turns it into a 400. Over HTTP a schema may use only the subset providers accept for
 * structured output, checked before anything is expanded; it is then measured with its `$ref`s expanded, so a few KB
 * that expand to megabytes are rejected before Zod or a provider sees them.
 */
export function outputSchemaFromJson(value: unknown): z.ZodType {
  if (!isObject(value)) throw new Error("must be a JSON Schema object");
  const definitions = value[DEFINITIONS_KEY];
  const target = (ref: string): unknown => {
    const name = ref.startsWith(REF_PREFIX) ? ref.slice(REF_PREFIX.length) : undefined;
    const decoded = name?.replace(/~1/g, "/").replace(/~0/g, "~");
    if (name === undefined || name.includes("/") || !isObject(definitions) || !Object.hasOwn(definitions, decoded!))
      throw new Error(`$ref must point to a schema in the root $defs: ${echo(ref)}`);
    return definitions[decoded!];
  };
  const valueSets = new Set<JsonSchemaObject>();
  checkSubset(value, "", 1, target, valueSets);
  measure(value, target);
  const { marked, values } = markValueSets(value, valueSets);
  let schema: z.ZodType;
  try {
    // A registry per call: the global one would keep each request's annotations (and `id` keys strongly) forever.
    schema = compileValueSets(z.fromJSONSchema(marked, { registry: z.registry() }), values);
  } catch (error) {
    throw new Error("cannot be converted: " + echo((error as Error).message));
  }
  checkConverted(schema);
  return schema;
}

interface ConvertedDef {
  type: string; shape?: Record<string, z.ZodType>; catchall?: z.ZodType; element?: z.ZodType; innerType?: z.ZodType; options?: readonly z.ZodType[];
  values?: readonly unknown[];
}
const defOf = (schema: z.ZodType) => schema._zod.def as unknown as ConvertedDef;
const CHILD_KEYS = ["catchall", "element", "innerType"] as const;

/** A copy of the schema with each value set replaced by a `const` naming it (unique to this call), and the values by name. */
function markValueSets(schema: JsonSchemaObject, valueSets: Set<JsonSchemaObject>): { marked: JsonSchemaObject; values: Map<unknown, readonly unknown[]> } {
  const values = new Map<unknown, readonly unknown[]>(), prefix = crypto.randomUUID() + ":";
  const mark = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(mark);
    if (!isObject(value)) return value;
    const copy = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, mark(child)]));
    if (!valueSets.has(value)) return copy;
    const name = prefix + values.size;
    values.set(name, (value[ENUM_KEY] ?? (value[ANY_OF_KEY] as JsonSchemaObject[]).map(branch => branch[CONST_KEY])) as unknown[]);
    delete copy[ENUM_KEY];
    delete copy[ANY_OF_KEY];
    return { ...copy, [CONST_KEY]: name };
  };
  return { marked: mark(schema) as JsonSchemaObject, values };
}

/**
 * The converted schema with each marked literal replaced by one membership check of its value set, `z.literal(values)`:
 * a union of literals would keep one issue per value for each failing element. Nodes above a replaced one are copied
 * with their description; shared `$ref` targets are replaced once.
 */
function compileValueSets(schema: z.ZodType, values: Map<unknown, readonly unknown[]>): z.ZodType {
  const done = new Map<z.ZodType, z.ZodType>();
  const visit = (node: z.ZodType): z.ZodType => {
    const known = done.get(node);
    if (known) return known;
    const def = defOf(node);
    const set = def.type === LITERAL_TYPE ? values.get(def.values![0]) : undefined;
    const next: ConvertedDef = { ...def, ...(set && { values: set }) };
    let changed = set !== undefined;
    const swap = (child: z.ZodType) => { const result = visit(child); changed ||= result !== child; return result; };
    if (def.shape) next.shape = Object.fromEntries(Object.entries(def.shape).map(([name, child]) => [name, swap(child)]));
    if (def.options) next.options = def.options.map(swap);
    for (const key of CHILD_KEYS) if (def[key]) next[key] = swap(def[key]);
    let result = node;
    if (changed) {
      result = node.clone(next as never);
      if (node.description !== undefined) result = result.describe(node.description);
    }
    done.set(node, result);
    return result;
  };
  return visit(schema);
}

/**
 * Throws unless every node of a converted schema is one the subset is meant to produce, and a union is only
 * `[schema, null]`: the JSON check predicts what Zod builds, this makes sure. Shared `$ref` targets are visited once.
 */
export function checkConverted(schema: z.ZodType): void {
  const seen = new Set<z.ZodType>(), pending = [schema];
  while (pending.length) {
    const node = pending.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    const def = defOf(node);
    const options = def.options ?? [];
    if (!CONVERTED_TYPES.has(def.type) ||
      (def.type === UNION_TYPE && (options.length !== 2 || !options.some(option => defOf(option).type === NULL_TYPE))))
      throw new Error(`converts to an unsupported Zod "${def.type}"`);
    pending.push(...Object.values(def.shape ?? {}), ...options, ...[def.catchall, def.element, def.innerType].filter(child => child !== undefined));
  }
}

/** Every keyword is in the subset with a value of the right shape; `level` stops the walk at MAX_OUTPUT_SCHEMA_DEPTH. */
function checkSubset(schema: unknown, path: string, level: number, target: (ref: string) => unknown, valueSets: Set<JsonSchemaObject>): void {
  if (!isObject(schema)) throw new Error("needs a schema object " + where(path));
  if (level > MAX_OUTPUT_SCHEMA_DEPTH) throw new Error(`nests deeper than ${MAX_OUTPUT_SCHEMA_DEPTH} levels with its $refs expanded`);
  const root = !path;
  const beside = Object.hasOwn(schema, ANY_OF_KEY)
    ? Object.keys(schema).find(key => !ANY_OF_SIBLINGS.includes(key) && !(root && ROOT_KEYWORDS.includes(key))) : undefined;
  if (beside !== undefined) throw new Error(`may not use "${echo(beside)}" beside "${ANY_OF_KEY}" ${where(path)}`);
  const invalid = (key: string, expected: string) => new Error(`has an invalid "${key}" ${where(path)}: expected ${expected}`);
  const schemas = (key: string, value: unknown) => {
    if (!isObject(value)) throw invalid(key, "an object of schemas");
    if (Object.hasOwn(value, PROTO_KEY)) throw new Error(`may not use the name "${PROTO_KEY}" ${where(path + pointer(key))}`);
    for (const [name, child] of Object.entries(value)) checkSubset(child, path + pointer(key) + pointer(name), level + 2, target, valueSets);
  };
  for (const [key, value] of Object.entries(schema)) {
    const rule = Object.hasOwn(VALUE_KEYWORDS, key) ? VALUE_KEYWORDS[key] : undefined;
    if (rule) {
      if (!rule[0](value)) throw invalid(key, rule[1]);
      if (key === ENUM_KEY) valueSets.add(schema);
      continue;
    }
    if (key === "properties" || (root && key === DEFINITIONS_KEY)) schemas(key, value);
    else if (key === "items") checkSubset(value, path + pointer(key), level + 1, target, valueSets);
    else if (key === "additionalProperties") { if (typeof value !== "boolean") checkSubset(value, path + pointer(key), level + 1, target, valueSets); }
    else if (key === ANY_OF_KEY) {
      const valueSet = isValueSetSize(value) && (value as unknown[]).every(isValueSetBranch);
      if (!valueSet && (!Array.isArray(value) || value.length !== 2 || !value.some(isNullBranch)))
        throw invalid(key, `[schema, { "type": "null" }] or 1 to ${MAX_OUTPUT_SCHEMA_ENUM_VALUES} { "const": scalar } branches`);
      if (valueSet) valueSets.add(schema);
      (value as unknown[]).forEach((child, index) => checkSubset(child, path + pointer(key) + "/" + index, level + 2, target, valueSets));
    } else if (key === REF_KEY) {
      if (typeof value !== "string") throw invalid(key, "a string");
      target(value);
    } else if (root && key === "$schema") { if (value !== SCHEMA_DIALECT) throw invalid(key, `"${SCHEMA_DIALECT}"`); }
    else throw new Error(`may not use "${echo(key)}" ${where(path)}`);
  }
  // Zod checks only the values of an enum or const, so a const or type beside them would be dropped instead of narrowing them.
  if (Object.hasOwn(schema, ENUM_KEY) && Object.hasOwn(schema, CONST_KEY)) throw new Error(`may not use "${CONST_KEY}" beside "${ENUM_KEY}" ${where(path)}`);
  const values = Object.hasOwn(schema, ENUM_KEY) ? schema[ENUM_KEY] as unknown[] : Object.hasOwn(schema, CONST_KEY) ? [schema[CONST_KEY]] : [];
  const types = [schema.type].flat() as string[];
  const stray = Object.hasOwn(schema, "type") ? values.findIndex(value => !types.some(type => TYPE_CHECKS[type]?.(value))) : -1;
  if (stray >= 0) throw new Error(`has a "type" that does not match the value ${echo(JSON.stringify(values[stray]))} ${where(path)}`);
}

/**
 * Measures the schema once with each `$ref` followed (one level per hop) and each target measured once, and rejects a
 * `$ref` that leads back to itself. Only a `$ref` keyword holds a string under that key once the subset is checked.
 * Recursion stops at MAX_OUTPUT_SCHEMA_DEPTH, so the walk cannot exhaust the stack.
 */
function measure(root: JsonSchemaObject, target: (ref: string) => unknown): void {
  const targets = new Map<unknown, Expanded>(), open = new Set<unknown>();
  const check = (expanded: Expanded, level: number): Expanded => {
    if (expanded.bytes > MAX_OUTPUT_SCHEMA_BYTES) throw new Error(`exceeds ${MAX_OUTPUT_SCHEMA_BYTES} bytes with its $refs expanded`);
    if (level - 1 + expanded.depth > MAX_OUTPUT_SCHEMA_DEPTH) throw new Error(`nests deeper than ${MAX_OUTPUT_SCHEMA_DEPTH} levels with its $refs expanded`);
    return expanded;
  };
  const follow = (ref: string, level: number): Expanded => {
    const schema = target(ref);
    if (open.has(schema)) throw new Error("has a $ref cycle");
    let expanded = targets.get(schema);
    if (!expanded) {
      open.add(schema);
      expanded = walk(schema, level);
      open.delete(schema);
      targets.set(schema, expanded);
    }
    return check(expanded, level);
  };
  const walk = (value: unknown, level: number): Expanded => {
    if (!value || typeof value !== "object") return { bytes: jsonBytes(value), depth: 0 };
    check({ bytes: 0, depth: 1 }, level);
    let bytes = 2, depth = 0;
    const entries: [string | undefined, unknown][] = Array.isArray(value) ? value.map(item => [undefined, item]) : Object.entries(value);
    for (const [index, [key, child]] of entries.entries()) {
      const expanded = key === REF_KEY && typeof child === "string" ? follow(child, level + 1) : walk(child, level + 1);
      bytes += expanded.bytes + (index ? 1 : 0) + (key === undefined ? 0 : jsonBytes(key) + 1);
      depth = Math.max(depth, expanded.depth);
      check({ bytes, depth: depth + 1 }, level);
    }
    return { bytes, depth: depth + 1 };
  };
  walk(root, 1);
}
