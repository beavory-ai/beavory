import type { JsonObject, JsonValue } from "@beavory/client";

export type FormField = { path: string; label: string; description?: string; required: boolean } &
  ({ kind: "text" | "number" | "boolean" } | { kind: "choice"; options: readonly JsonValue[] });
/** `json`: the schema says more than plain fields can show, so the user writes the value as JSON. */
export type JsonForm = { kind: "confirm" } | { kind: "fields"; fields: readonly FormField[] } | { kind: "json" };
export type FormValues = Readonly<Record<string, unknown>>;

/** The key of the only value of a `confirm` and a `json` form. */
export const FORM_VALUE = "value";
const FIELD_KINDS: Readonly<Record<string, "text" | "number" | "boolean">> = { string: "text", number: "number", integer: "number", boolean: "boolean" };
/** Keywords that can change what a plain field may hold. */
const COMPLEX_KEYWORDS = ["$ref", "anyOf", "oneOf", "allOf", "not", "if", "patternProperties", "dependentSchemas"];

export function describeForm(schema: JsonObject): JsonForm {
  if (COMPLEX_KEYWORDS.some(key => key in schema)) return { kind: "json" };
  if (schema.type === "boolean") return { kind: "confirm" };
  const { properties, required, additionalProperties } = schema;
  if (schema.type !== "object" || !isObject(properties) || isObject(additionalProperties)) return { kind: "json" };
  const names = Array.isArray(required) ? required : [];
  const fields = Object.entries(properties).map(([path, property]) => field(path, property, names.includes(path)));
  return fields.every(value => value !== null) ? { kind: "fields", fields } : { kind: "json" };
}

function field(path: string, schema: JsonValue, required: boolean): FormField | null {
  if (!isObject(schema) || COMPLEX_KEYWORDS.some(key => key in schema)) return null;
  const base = {
    path, required, label: typeof schema.title === "string" ? schema.title : path,
    ...(typeof schema.description === "string" ? { description: schema.description } : {}),
  };
  const options = Array.isArray(schema.enum) ? schema.enum : "const" in schema ? [schema.const!] : null;
  if (options) return options.every(option => !isObject(option) && !Array.isArray(option)) ? { ...base, kind: "choice", options } : null;
  const kind = typeof schema.type === "string" ? FIELD_KINDS[schema.type] : undefined;
  return kind ? { ...base, kind } : null;
}

/** The value to send. The server validates it; this only refuses what cannot be read. */
export function readForm(form: JsonForm, values: FormValues): JsonValue {
  if (form.kind === "confirm") return values[FORM_VALUE] === true;
  if (form.kind === "json") {
    try { return JSON.parse(String(values[FORM_VALUE] ?? "")) as JsonValue; }
    catch (cause) { throw new Error("This is not valid JSON", { cause }); }
  }
  return Object.fromEntries(form.fields.flatMap((field): [string, JsonValue][] => {
    const value = values[field.path];
    if (value !== undefined && value !== "") {
      if (field.kind !== "number") return [[field.path, value as JsonValue]];
      const number = Number(value);
      if (!Number.isFinite(number)) throw new Error(`${field.label} must be a number`);
      return [[field.path, number]];
    }
    if (!field.required) return [];
    // An empty text is a value; anything else must be the user's own choice.
    if (field.kind === "text") return [[field.path, ""]];
    throw new Error(`${field.label} is required`);
  }));
}

function isObject(value: unknown): value is JsonObject { return value !== null && typeof value === "object" && !Array.isArray(value); }
