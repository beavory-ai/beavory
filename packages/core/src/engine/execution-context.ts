import type { Agent } from "../agent.js";
import type { Tool } from "../tools/tool.js";
import type { JsonObject } from "../helpers/json.js";
import { fail } from "../errors.js";
import { DATA_TARGET, checkJson, invalid, parseData } from "../helpers/schema-data.js";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const UNKNOWN_TOOL = "UnknownTool";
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
    if (tool.contextSchema) tool.checkContext(context);
}
/** Plain JS and HTTP may give anything for `disabledTools`. */
export function requireToolNames(names: unknown): void {
  if (names !== undefined && !(Array.isArray(names) && names.every((name) => typeof name === "string")))
    fail(INVALID_CONFIGURATION, "disabledTools must be an array of tool names");
}
/** A name no tool has is refused: a misspelled one would leave its tool on without a word. */
export function checkDisabledTools(tools: readonly Tool[], names: readonly string[] = []): void {
  const unknown = names.find((name) => !tools.some((tool) => tool.name === name));
  if (unknown !== undefined) fail(UNKNOWN_TOOL, "disabledTools names a tool the Agent does not have: " + unknown);
}
