import { z } from "zod";

export const MAX_OUTPUT_SCHEMA_BYTES = 65536;
export const MAX_OUTPUT_SCHEMA_DEPTH = 32;
const REF_KEY = "$ref";
const DEFINITION_KEYS = ["$defs", "definitions"];
// They compile a client-supplied regular expression that core then runs over model output on the event loop.
const REGEX_KEYWORDS = ["pattern", "patternProperties"];
// Zod's own lists (zod/v4/classic/from-json-schema.js): keywords whose value is a schema or an array of them, and keywords that map names to schemas.
const SCHEMA_KEYWORDS = new Set([
  "items", "prefixItems", "additionalItems", "additionalProperties", "contains", "propertyNames", "not", "if", "then", "else",
  "allOf", "anyOf", "oneOf", "unevaluatedItems", "unevaluatedProperties", "contentSchema",
]);
const SCHEMA_MAP_KEYWORDS = new Set(["properties", "patternProperties", "dependentSchemas", "dependencies", "$defs", "definitions"]);
const encoder = new TextEncoder();

type JsonSchemaObject = Record<string, unknown>;
/** Where a value sits: a schema, an object mapping names to schemas, or instance data such as `const` or `examples`. */
type Position = "schema" | "map" | "data";
/** A value's size in JSON bytes and its nesting depth, with every `$ref` replaced by its target. */
interface Expanded { bytes: number; depth: number }
const isObject = (value: unknown): value is JsonSchemaObject => !!value && typeof value === "object" && !Array.isArray(value);
const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

/**
 * The request's `outputJsonSchema` as the Zod schema core's `outputSchema` takes. Throws an Error whose message says
 * what is wrong; the caller turns it into a 400. The schema is measured with its `$ref`s expanded, so a few KB that
 * expand to megabytes are rejected before Zod or a provider sees them.
 */
export function outputSchemaFromJson(value: unknown): z.ZodType {
  if (!isObject(value)) throw new Error("must be a JSON Schema object");
  measure(value);
  try {
    // A registry per call: the global one would keep each request's annotations (and `id` keys strongly) forever.
    return z.fromJSONSchema(value, { registry: z.registry() });
  } catch (error) {
    throw new Error("cannot be converted: " + (error as Error).message);
  }
}

/**
 * Walks the schema once, following each `$ref` (one level per hop) and measuring each target once. Every `$ref` must
 * name a schema in the root `$defs` or `definitions`, the only targets Zod resolves, and none may lead back to itself.
 * Recursion stops at MAX_OUTPUT_SCHEMA_DEPTH, so the walk cannot exhaust the stack.
 */
function measure(root: JsonSchemaObject): void {
  // The same lookup as Zod's: `$defs`, else `definitions`.
  const definitions = root.$defs || root.definitions;
  const targets = new Map<unknown, Expanded>(), open = new Set<unknown>();
  const check = (expanded: Expanded, level: number): Expanded => {
    if (expanded.bytes > MAX_OUTPUT_SCHEMA_BYTES) throw new Error(`exceeds ${MAX_OUTPUT_SCHEMA_BYTES} bytes with its $refs expanded`);
    if (level - 1 + expanded.depth > MAX_OUTPUT_SCHEMA_DEPTH) throw new Error(`nests deeper than ${MAX_OUTPUT_SCHEMA_DEPTH} levels with its $refs expanded`);
    return expanded;
  };
  const follow = (ref: string, level: number): Expanded => {
    const [hash, key, name, ...rest] = ref.split("/");
    const decoded = name?.replace(/~1/g, "/").replace(/~0/g, "~");
    if (hash !== "#" || !DEFINITION_KEYS.includes(key!) || decoded === undefined || rest.length ||
      !isObject(definitions) || !Object.hasOwn(definitions, decoded)) throw new Error(`$ref must point to a schema in the root $defs: ${ref}`);
    const target = definitions[decoded];
    if (open.has(target)) throw new Error("has a $ref cycle");
    let expanded = targets.get(target);
    if (!expanded) {
      open.add(target);
      expanded = walk(target, level, "schema");
      open.delete(target);
      targets.set(target, expanded);
    }
    return check(expanded, level);
  };
  const walk = (value: unknown, level: number, position: Position): Expanded => {
    if (!value || typeof value !== "object") return { bytes: jsonBytes(value), depth: 0 };
    check({ bytes: 0, depth: 1 }, level);
    let bytes = 2, depth = 0;
    const entries: [string | undefined, unknown][] = Array.isArray(value) ? value.map(item => [undefined, item]) : Object.entries(value);
    for (const [index, [key, child]] of entries.entries()) {
      let expanded: Expanded;
      if (key === undefined || position !== "schema") expanded = walk(child, level + 1, position === "map" && key !== undefined ? "schema" : position);
      else if (REGEX_KEYWORDS.includes(key)) throw new Error(`may not use ${key}`);
      else if (key === REF_KEY && typeof child === "string") expanded = follow(child, level + 1);
      else expanded = walk(child, level + 1, SCHEMA_KEYWORDS.has(key) ? "schema" : SCHEMA_MAP_KEYWORDS.has(key) ? "map" : "data");
      bytes += expanded.bytes + (index ? 1 : 0) + (key === undefined ? 0 : jsonBytes(key) + 1);
      depth = Math.max(depth, expanded.depth);
      check({ bytes, depth: depth + 1 }, level);
    }
    return { bytes, depth: depth + 1 };
  };
  walk(root, 1, "schema");
}
