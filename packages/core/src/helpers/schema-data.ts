import { z } from "zod";
import { BeavoryError, fail } from "../errors.js";
import { assertJson, hasUnstorableText, type JsonValue } from "./json.js";

const INVALID_DATA = "InvalidData";
const INVALID_CONFIGURATION = "InvalidConfiguration";
export const DATA_TARGET = {
  CONTEXT: "context",
  TOOL_OUTPUT: "toolOutput",
  PROGRESS: "progress",
  PAYLOAD: "payload",
  RESPONSE: "response",
  OUTPUT: "output",
  STATE: "state",
  RECORD: "record",
  INPUT: "input",
  UPDATE: "update",
  METADATA: "metadata",
} as const;
export type DataTarget = (typeof DATA_TARGET)[keyof typeof DATA_TARGET];

/** Throws InvalidConfiguration for a value that is not a Zod schema; `undefined` (no schema) passes. */
export function requireSchema(schema: unknown, name: string): void {
  if (schema !== undefined && !(schema instanceof z.ZodType))
    fail(INVALID_CONFIGURATION, name + " must be a Zod schema");
}

type SchemaDef = { type: string } & Record<string, unknown>;
const HIDDEN_SEGMENT = "*";
const ROOT_PATH = "result";
const NO_PAYLOAD_SCHEMA_ISSUE = "no payloadSchema is declared, so suspend takes no payload";
const VALUE_PATH = "value";
const JSON_EXPECTATION = "expected JSON data";
const STORABLE_EXPECTATION = "expected text without U+0000 or lone surrogates";
const NOT_JSON_ISSUE = `${VALUE_PATH}: ${JSON_EXPECTATION}`;
// Schema kinds that wrap one inner schema without adding a path segment.
const INNER_SCHEMA = { optional: "innerType", nullable: "innerType", default: "innerType", prefault: "innerType", catch: "innerType", readonly: "innerType", nonoptional: "innerType", success: "innerType" } as const;
const defOf = (schema: unknown) => (schema as { _zod?: { def?: SchemaDef } })?._zod?.def;

/** The object, array, tuple, record and map schemas a value at this position may be checked against. */
function containers(schemas: readonly unknown[]): SchemaDef[] {
  const found: SchemaDef[] = [];
  const seen = new Set<unknown>();
  const visit = (schema: unknown): void => {
    const def = defOf(schema);
    if (!def || seen.has(schema)) return;
    seen.add(schema);
    if (def.type in INNER_SCHEMA) visit(def[INNER_SCHEMA[def.type as keyof typeof INNER_SCHEMA]]);
    else if (def.type === "pipe") (visit(def.in), visit(def.out));
    else if (def.type === "lazy") visit((def.getter as () => unknown)());
    else if (def.type === "union") (def.options as unknown[]).forEach(visit);
    else if (def.type === "intersection") (visit(def.left), visit(def.right));
    else found.push(def);
  };
  schemas.forEach(visit);
  return found;
}

/** An issue path with schema field names and array indexes; keys taken from the data (record, map, catchall) become "*". */
function issuePath(schema: z.ZodType, path: readonly PropertyKey[]): string {
  let current: unknown[] = [schema];
  return path
    .map((segment) => {
      const next: unknown[] = [];
      let named = false;
      for (const def of containers(current)) {
        const shape = def.shape as Record<string, unknown> | undefined;
        if (def.type === "object" && typeof segment === "string" && shape && Object.hasOwn(shape, segment)) {
          next.push(shape[segment]);
          named = true;
        } else if (def.type === "object" && def.catchall) next.push(def.catchall);
        else if ((def.type === "array" || def.type === "tuple") && typeof segment === "number") {
          next.push(def.type === "array" ? def.element : ((def.items as unknown[])[segment] ?? def.rest));
          named = true;
        } else if (def.type === "record" || def.type === "map") next.push(def.valueType);
      }
      current = next;
      return named ? String(segment) : HIDDEN_SEGMENT;
    })
    .join(".");
}

/** @internal "path: expected x" strings; keys taken from data become "*". */
export function formatIssues(schema: z.ZodType, issues: readonly z.core.$ZodIssue[]): string[] {
  return issues.map(
    (issue) =>
      (issuePath(schema, issue.path) || ROOT_PATH) +
      ": " +
      ("expected" in issue ? "expected " + issue.expected : issue.code),
  );
}

/** @internal */
export function invalid(target: DataTarget, issues: string[], details?: Record<string, unknown>, cause?: unknown): never {
  throw new BeavoryError(INVALID_DATA, `${target} does not match its schema: ${issues.join("; ")}`, {
    details: { target, issues, ...details },
    ...(cause !== undefined ? { cause } : {}),
  });
}

/** @internal Asserts JSON output, reporting only a fixed issue as InvalidData with `details`. */
export function checkJson(output: unknown, target: DataTarget, details?: Record<string, unknown>): void {
  try {
    assertJson(output);
  } catch (error) {
    if (!(error instanceof BeavoryError) || error.code !== INVALID_DATA) throw error;
    // assertJson's message may describe the data, so only a fixed issue is reported.
    invalid(target, [NOT_JSON_ISSUE], details);
  }
}

/** @internal Asserts JSON every backend can store (no U+0000 or lone surrogates), reporting a fixed issue at `path` as InvalidData with `details`. */
export function checkStorable(value: unknown, target: DataTarget, details?: Record<string, unknown>, path = VALUE_PATH): void {
  let expected: string | null = null;
  try {
    assertJson(value);
    if (hasUnstorableText(value)) expected = STORABLE_EXPECTATION;
  } catch (error) {
    if (!(error instanceof BeavoryError) || error.code !== INVALID_DATA) throw error;
    expected = JSON_EXPECTATION;
  }
  if (expected) invalid(target, [`${path}: ${expected}`], details);
}

/** Parses with the schema, then assertJson on the output. Throws InvalidData with details { target, issues, ...details }. */
export function parseData<S extends z.ZodType>(
  schema: S,
  value: unknown,
  target: DataTarget,
  details?: Record<string, unknown>,
): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) invalid(target, formatIssues(schema, parsed.error.issues), details);
  checkJson(parsed.data, target, details);
  return parsed.data;
}

export async function parseDataAsync<S extends z.ZodType>(
  schema: S,
  value: unknown,
  target: DataTarget,
  details?: Record<string, unknown>,
): Promise<z.output<S>> {
  const parsed = await schema.safeParseAsync(value);
  if (!parsed.success) invalid(target, formatIssues(schema, parsed.error.issues), details);
  checkJson(parsed.data, target, details);
  return parsed.data;
}

/** A suspend payload: parsed with the payloadSchema; without one only `undefined` or `null` is accepted and the stored payload is null. */
export function parsePayload(
  schema: z.ZodType | undefined,
  payload: unknown,
  details: Record<string, unknown>,
): JsonValue {
  if (schema) return parseData(schema, payload, DATA_TARGET.PAYLOAD, details) as JsonValue;
  if (payload !== undefined && payload !== null) invalid(DATA_TARGET.PAYLOAD, [NO_PAYLOAD_SCHEMA_ISSUE], details);
  return null;
}
