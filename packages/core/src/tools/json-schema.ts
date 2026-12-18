import { z } from "zod";
import { fail } from "../errors.js";
import { immutable, type JsonObject } from "../helpers/json.js";

const INVALID_CONFIGURATION = "InvalidConfiguration";

/** A Zod schema as frozen plain JSON Schema; one JSON Schema cannot represent fails as InvalidConfiguration. */
export function jsonSchema(schema: z.ZodType, io: "input" | "output"): JsonObject {
  // A transform's output type is unknown to Zod, so the output side describes it as any.
  const unrepresentable = io === "output" ? "any" : "throw";
  let converted: unknown;
  try {
    converted = z.toJSONSchema(schema, { io, unrepresentable });
  } catch (error) {
    fail(INVALID_CONFIGURATION, "Schema cannot be represented as JSON Schema: " + (error as Error).message);
  }
  // Zod attaches a non-enumerable Standard Schema validator; keep only JSON.
  return immutable(JSON.parse(JSON.stringify(converted))) as JsonObject;
}
