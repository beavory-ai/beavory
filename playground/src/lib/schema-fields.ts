import type { JsonObject, JsonValue } from "@beavory/client";

/** `path` is empty for a value that is no object. */
export interface SchemaField { path: string; type: string; required: boolean; description?: string }

/** What a JSON Schema asks for, as rows to read; the schema itself has the last word. */
export function schemaFields(schema: JsonObject): SchemaField[] {
  const inner = children("", schema);
  // `{ properties: {} }` takes nothing; an object without `properties` may hold anything.
  return schema.type === "object" && isObject(schema.properties) ? inner : [row("", schema, true), ...inner];
}

function children(path: string, schema: JsonObject): SchemaField[] {
  if (isObject(schema.items)) return children(path + "[]", schema.items);
  if (!isObject(schema.properties)) return [];
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(schema.properties).flatMap(([name, property]) => {
    const inner = path ? `${path}.${name}` : name, value = isObject(property) ? property : {};
    return [row(inner, value, required.includes(name)), ...children(inner, value)];
  });
}
function row(path: string, schema: JsonObject, required: boolean): SchemaField {
  return { path, type: typeName(schema), required, ...(typeof schema.description === "string" ? { description: schema.description } : {}) };
}
function typeName(schema: JsonValue | undefined): string {
  if (!isObject(schema)) return "any";
  if (typeof schema.$ref === "string") return schema.$ref.split("/").at(-1)!;
  if ("const" in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map(value => JSON.stringify(value)).join(" | ");
  const variants = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(variants)) return variants.map(typeName).join(" | ");
  if (Array.isArray(schema.type)) return schema.type.join(" | ");
  if (schema.type === "array") { const item = typeName(schema.items); return item.includes(" ") ? `(${item})[]` : item + "[]"; }
  return typeof schema.type === "string" ? schema.type : "any";
}
function isObject(value: unknown): value is JsonObject { return value !== null && typeof value === "object" && !Array.isArray(value); }
