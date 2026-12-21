import { z } from "zod";
import { TessarServerError } from "../errors.js";
import { bad } from "./protocol.js";

export const MAX_OUTPUT_SCHEMA_BYTES = 65536;
export const MAX_OUTPUT_SCHEMA_DEPTH = 32;
const FIELD = "options.outputJsonSchema";
const DEFINITION_KEYS = ["$defs", "definitions"];
const REF_KEY = "$ref";
const encoder = new TextEncoder();

type JsonSchemaObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonSchemaObject => !!value && typeof value === "object" && !Array.isArray(value);

/** The request's `outputJsonSchema` as the Zod schema core's `outputSchema` takes; a schema that is too large, too deep, has a non-local or cyclic `$ref`, or that Zod cannot convert is a 400. */
export function outputSchemaFromJson(value: unknown): z.ZodType {
  if (!isObject(value)) bad(FIELD + " must be a JSON Schema object");
  if (tooDeep(value, 1)) bad(`${FIELD} nests deeper than ${MAX_OUTPUT_SCHEMA_DEPTH} levels`);
  if (encoder.encode(JSON.stringify(value)).length > MAX_OUTPUT_SCHEMA_BYTES) bad(`${FIELD} exceeds ${MAX_OUTPUT_SCHEMA_BYTES} bytes`);
  try {
    checkRefs(value);
    // A registry per call: the global one would keep each request's annotations (and `id` keys strongly) forever.
    return z.fromJSONSchema(value, { registry: z.registry() });
  } catch (error) {
    // A long `$ref` chain can exhaust the stack in either walk; that is the caller's schema, not a server fault.
    if (TessarServerError.isInstance(error)) throw error;
    return bad(`${FIELD} cannot be converted: ${(error as Error).message}`);
  }
}

function tooDeep(value: unknown, level: number): boolean {
  if (!value || typeof value !== "object") return false;
  if (level > MAX_OUTPUT_SCHEMA_DEPTH) return true;
  return Object.values(value).some(child => tooDeep(child, level + 1));
}

/**
 * Every `$ref` must name a schema in the root `$defs` or `definitions`, the only targets Zod resolves, and no chain of
 * them may lead back to a schema it started from. Zod never fetches, but would turn a cycle into a lazy recursive schema.
 * shortcut: a `$ref` key inside instance data (`const`, `default`, `examples`) is checked as a reference too; walk only schema positions if a caller needs such data.
 */
function checkRefs(root: JsonSchemaObject): void {
  // The same lookup as Zod's: `$defs`, else `definitions`.
  const definitions = root.$defs || root.definitions;
  const open = new Set<unknown>(), done = new Set<unknown>();
  const target = (ref: string): unknown => {
    const [hash, key, name, ...rest] = ref.split("/");
    const decoded = name?.replace(/~1/g, "/").replace(/~0/g, "~");
    if (hash !== "#" || !DEFINITION_KEYS.includes(key!) || decoded === undefined || rest.length ||
      !isObject(definitions) || !Object.hasOwn(definitions, decoded)) bad(`${FIELD} $ref must point to a schema in the root $defs: ${ref}`);
    return definitions[decoded];
  };
  const follow = (schema: unknown): void => {
    if (done.has(schema)) return;
    if (open.has(schema)) bad(FIELD + " has a $ref cycle");
    open.add(schema);
    visit(schema);
    open.delete(schema);
    done.add(schema);
  };
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    for (const [key, child] of Object.entries(node)) {
      if (key === REF_KEY && typeof child === "string") follow(target(child));
      else visit(child);
    }
  };
  visit(root);
}
