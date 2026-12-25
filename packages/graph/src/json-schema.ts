import { z } from "zod";
import { fail, immutable, type JsonObject } from "@beavory/core";
import { INVALID_CONFIGURATION } from "./errors.js";

/** A Zod schema's input side as frozen plain JSON Schema; one JSON Schema cannot represent fails as InvalidConfiguration. */
export function jsonSchema(schema: z.ZodType): JsonObject {
  let converted: unknown;
  try {
    converted = z.toJSONSchema(schema, { io: "input" });
  } catch (error) {
    fail(INVALID_CONFIGURATION, "Schema cannot be represented as JSON Schema: " + (error as Error).message);
  }
  // Zod attaches a non-enumerable Standard Schema validator; keep only JSON.
  return immutable(JSON.parse(JSON.stringify(converted))) as JsonObject;
}
