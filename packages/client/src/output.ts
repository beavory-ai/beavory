import type { z } from "zod";
import { CLIENT_ERROR_CODE, BeavoryClientError } from "./errors.js";
import type { JsonObject, JsonValue, RuntimeState } from "./wire.js";

const COMPLETED = "completed";
/**
 * The `format`s z.toJSONSchema() writes beside a `pattern` that the server's `z.fromJSONSchema` also turns into Zod's own
 * check. Zod writes no pattern beside `uri` or `jwt`, no `format` for `z.iso.time()`, and `uuid` for `z.guid()`; the
 * server does not check `cidrv4`, `cidrv6` or `hex`, so their pattern is sent and refused.
 */
const SERVER_CHECKED_FORMATS = new Set([
  "email", "uuid", "date-time", "date", "duration", "hostname", "ipv4", "ipv6", "mac", "base64", "base64url", "e164", "iban",
  "emoji", "nanoid", "cuid", "cuid2", "ulid", "xid", "ksuid",
]);
/**
 * The model writes what the schema outputs: a defaulted key is required, so its default tells it nothing, and the server
 * takes no `default`. The server refuses a `pattern` (a caller's regular expression), so a format it checks, such as
 * `z.email()`'s, is sent without its pattern; any other pattern is sent, and refused, rather than dropped unchecked.
 */
const OUTPUT_JSON_SCHEMA: z.core.ToJSONSchemaParams = {
  io: "output",
  override: ({ jsonSchema }) => {
    delete jsonSchema.default;
    if (typeof jsonSchema.format === "string" && SERVER_CHECKED_FORMATS.has(jsonSchema.format)) delete jsonSchema.pattern;
  },
};

/** Call options as the server takes them: `outputSchema` is sent as JSON Schema, `outputJsonSchema`. */
export function wireOptions<O extends { outputSchema?: z.ZodType }>(options: O): Omit<O, "outputSchema"> & { outputJsonSchema?: JsonObject } {
  const { outputSchema, ...rest } = options;
  if (outputSchema === undefined) return rest;
  try {
    return { ...rest, outputJsonSchema: outputSchema.toJSONSchema(OUTPUT_JSON_SCHEMA) as JsonObject };
  } catch (cause) {
    throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_CONFIGURATION, "outputSchema cannot be represented as JSON Schema: " + (cause as Error).message, { cause });
  }
}

/** A completed execution's `output` parsed by the call's `outputSchema`, as core parses it; partial and null outputs stay as sent. */
export function parseOutput(schema: z.ZodType, status: RuntimeState["status"], output: JsonValue | null): JsonValue | null {
  if (status !== COMPLETED || output === null) return output;
  const parsed = schema.safeParse(output);
  if (!parsed.success)
    throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_RESPONSE, "The output does not match outputSchema", { cause: parsed.error });
  // Parsed from JSON by a schema JSON Schema can represent: JSON again, typed by the caller as the schema's output.
  return parsed.data as JsonValue;
}
