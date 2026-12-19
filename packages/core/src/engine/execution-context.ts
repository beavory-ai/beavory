import type { Agent } from "../agent.js";
import { TessarError } from "../errors.js";
import { assertJson, type JsonObject } from "../helpers/json.js";
import { DATA_TARGET, parseData } from "../helpers/schema-data.js";

const INVALID_DATA = "InvalidData";
const NOT_OBJECT_MESSAGE = "context must be a plain object";

function requireObject(value: unknown): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TessarError(INVALID_DATA, NOT_OBJECT_MESSAGE, {
      details: { target: DATA_TARGET.CONTEXT, issues: [NOT_OBJECT_MESSAGE] },
    });
  return value as JsonObject;
}

/** The context an execution stores: parsed by the Agent's contextSchema, or checked as a plain JSON object without one. */
export function admitContext(agent: Agent<any>, value: unknown): JsonObject | null {
  const schema = agent.contextSchema;
  if (schema) return requireObject(parseData(schema, value, DATA_TARGET.CONTEXT));
  if (value === undefined) return null;
  assertJson(value);
  return requireObject(value);
}
