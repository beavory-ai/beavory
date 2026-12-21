import type { z } from "zod";
import { CLIENT_ERROR_CODE, TessarClientError } from "./errors.js";
import type { JsonObject, JsonValue, RuntimeState } from "./wire.js";

const COMPLETED = "completed";
/**
 * The model writes what the schema outputs: a defaulted key is required, so its default tells it nothing, and the server
 * takes no `default`. The server refuses a `pattern` (a caller's regular expression), so a string format such as
 * `z.email()` is sent as its `format` only, which the server checks with Zod's own; the client parses with the full schema.
 */
const OUTPUT_JSON_SCHEMA: z.core.ToJSONSchemaParams = {
  io: "output",
  override: ({ jsonSchema }) => {
    delete jsonSchema.default;
    if (jsonSchema.format !== undefined) delete jsonSchema.pattern;
  },
};

/** Call options as the server takes them: `outputSchema` is sent as JSON Schema, `outputJsonSchema`. */
export function wireOptions<O extends { outputSchema?: z.ZodType }>(options: O): Omit<O, "outputSchema"> & { outputJsonSchema?: JsonObject } {
  const { outputSchema, ...rest } = options;
  if (outputSchema === undefined) return rest;
  try {
    return { ...rest, outputJsonSchema: outputSchema.toJSONSchema(OUTPUT_JSON_SCHEMA) as JsonObject };
  } catch (cause) {
    throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_CONFIGURATION, "outputSchema cannot be represented as JSON Schema: " + (cause as Error).message, { cause });
  }
}

/** A completed execution's `output` parsed by the call's `outputSchema`, as core parses it; partial and null outputs stay as sent. */
export function parseOutput(schema: z.ZodType, status: RuntimeState["status"], output: JsonValue | null): JsonValue | null {
  if (status !== COMPLETED || output === null) return output;
  const parsed = schema.safeParse(output);
  if (!parsed.success)
    throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_RESPONSE, "The output does not match outputSchema", { cause: parsed.error });
  // Parsed from JSON by a schema JSON Schema can represent: JSON again, typed by the caller as the schema's output.
  return parsed.data as JsonValue;
}
