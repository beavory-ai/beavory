import type { Agent } from "../agent.js";
import type { Tool } from "../tools/tool.js";
import type { JsonObject } from "../helpers/json.js";
import { DATA_TARGET, checkJson, invalid, parseData } from "../helpers/schema-data.js";

const NOT_OBJECT_ISSUE = "value: expected object";

function requireObject(value: unknown): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    invalid(DATA_TARGET.CONTEXT, [NOT_OBJECT_ISSUE]);
  return value as JsonObject;
}

/** The context an execution stores: parsed by the Agent's contextSchema, or checked as a plain JSON object without one. */
export function admitContext(agent: Agent<any, any, any>, value: unknown): JsonObject | null {
  const schema = agent.contextSchema;
  if (schema) return requireObject(parseData(schema, value, DATA_TARGET.CONTEXT));
  if (value === undefined) return null;
  checkJson(value, DATA_TARGET.CONTEXT);
  return requireObject(value);
}

/** Fails with InvalidData when a tool's contextSchema does not accept the context, so the mismatch surfaces before any model call. */
export function checkToolContexts(tools: readonly Tool[], context: JsonObject | null): void {
  for (const tool of tools)
    if (tool.contextSchema) parseData(tool.contextSchema, context, DATA_TARGET.CONTEXT, { tool: tool.name });
}
