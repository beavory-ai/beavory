import { z } from "zod";

export const MAX_OUTPUT_SCHEMA_BYTES = 65536;
export const MAX_OUTPUT_SCHEMA_DEPTH = 32;
const REF_KEY = "$ref";
const DEFINITION_KEYS = ["$defs", "definitions"];
const TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"];
const NULL_TYPE = "null";
const encoder = new TextEncoder();

type JsonSchemaObject = Record<string, unknown>;
/** A value's size in JSON bytes and its nesting depth, with every `$ref` replaced by its target. */
interface Expanded { bytes: number; depth: number }
const isObject = (value: unknown): value is JsonSchemaObject => !!value && typeof value === "object" && !Array.isArray(value);
const isScalar = (value: unknown) => value === null || ["string", "number", "boolean"].includes(typeof value);
const isCount = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;
const isType = (value: unknown) => typeof value === "string" && TYPES.includes(value);
const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
const where = (path: string) => path ? "at " + path : "at the root";
const pointer = (key: string) => "/" + key.replace(/~/g, "~0").replace(/\//g, "~1");

/**
 * Keywords of the structured-output subset whose value is not a schema, with the check and what it expects.
 * A `[name, "null"]` type makes Zod convert the schema once per entry, but its `null` branch converts no subschema.
 */
const VALUE_KEYWORDS: Record<string, [check: (value: unknown) => boolean, expected: string]> = {
  type: [value => isType(value) ||
    (Array.isArray(value) && value.length === 2 && isType(value[0]) && value[0] !== NULL_TYPE && value[1] === NULL_TYPE), 'a type name or [name, "null"]'],
  required: [value => Array.isArray(value) && value.every(item => typeof item === "string"), "an array of strings"],
  enum: [value => Array.isArray(value) && value.every(isScalar), "an array of JSON scalars"],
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
  const definitions = value.$defs || value.definitions;
  const target = (ref: string): unknown => {
    const [hash, key, name, ...rest] = ref.split("/");
    const decoded = name?.replace(/~1/g, "/").replace(/~0/g, "~");
    // The same lookup as Zod's: `$defs`, else `definitions`.
    if (hash !== "#" || !DEFINITION_KEYS.includes(key!) || decoded === undefined || rest.length ||
      !isObject(definitions) || !Object.hasOwn(definitions, decoded)) throw new Error(`$ref must point to a schema in the root $defs: ${ref}`);
    return definitions[decoded];
  };
  checkSubset(value, "", 1, target);
  measure(value, target);
  try {
    // A registry per call: the global one would keep each request's annotations (and `id` keys strongly) forever.
    return z.fromJSONSchema(value, { registry: z.registry() });
  } catch (error) {
    throw new Error("cannot be converted: " + (error as Error).message);
  }
}

/** Every keyword is in the subset with a value of the right shape; `level` stops the walk at MAX_OUTPUT_SCHEMA_DEPTH. */
function checkSubset(schema: unknown, path: string, level: number, target: (ref: string) => unknown): void {
  if (!isObject(schema)) throw new Error("needs a schema object " + where(path));
  if (level > MAX_OUTPUT_SCHEMA_DEPTH) throw new Error(`nests deeper than ${MAX_OUTPUT_SCHEMA_DEPTH} levels with its $refs expanded`);
  const root = !path;
  const invalid = (key: string, expected: string) => new Error(`has an invalid "${key}" ${where(path)}: expected ${expected}`);
  const schemas = (key: string, value: unknown) => {
    if (!isObject(value)) throw invalid(key, "an object of schemas");
    for (const [name, child] of Object.entries(value)) checkSubset(child, path + pointer(key) + pointer(name), level + 2, target);
  };
  for (const [key, value] of Object.entries(schema)) {
    const rule = Object.hasOwn(VALUE_KEYWORDS, key) ? VALUE_KEYWORDS[key] : undefined;
    if (rule) { if (!rule[0](value)) throw invalid(key, rule[1]); continue; }
    if (key === "properties" || (root && DEFINITION_KEYS.includes(key))) schemas(key, value);
    else if (key === "items") checkSubset(value, path + pointer(key), level + 1, target);
    else if (key === "additionalProperties") { if (typeof value !== "boolean") checkSubset(value, path + pointer(key), level + 1, target); }
    else if (key === "anyOf") {
      if (!Array.isArray(value) || !value.length) throw invalid(key, "a non-empty array of schemas");
      value.forEach((child, index) => checkSubset(child, path + pointer(key) + "/" + index, level + 2, target));
    } else if (key === REF_KEY) {
      if (typeof value !== "string") throw invalid(key, "a string");
      target(value);
    } else if (!(root && key === "$schema" && typeof value === "string")) throw new Error(`may not use "${key}" ${where(path)}`);
  }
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
