import { fail } from "../errors.js";
import { assertJson } from "../helpers/json.js";

const INVALID_HOOK_RESULT = "InvalidHookResult";
const ALLOW = "allow";
const TERMINAL_DECISIONS: readonly string[] = ["deny", "stop"];

/** Decision values accepted by each built-in decision event. */
export const DECISION_VALUES: Readonly<Record<string, readonly string[]>> = {
  "stream.before": ["allow", "stop", "suspend"],
  "tool.before": ["allow", "deny", "stop", "suspend"],
  "turn.decision": ["allow", "continue", "stop", "suspend"],
  "model.select": ["allow", "select", "suspend"],
  "model.recover": ["deny", "retry", "suspend"],
  "session.model.before-change": ["allow", "deny"],
  "session.thread.before-switch": ["allow", "deny"],
  "thread.before-fork": ["allow", "deny"],
  "thread.before-rename": ["allow", "deny"],
  "thread.before-delete": ["allow", "deny"],
};

/** A denial or stop ends a decision: later handlers cannot overturn it. */
export function isTerminalDecision(value: unknown): boolean {
  return TERMINAL_DECISIONS.includes((value as { decision?: string } | null | undefined)?.decision ?? "");
}

/** Combine a handler result with the decision so far; a plain allow keeps an earlier choice. */
export function mergeDecision(current: unknown, result: unknown): unknown {
  if (result === undefined || isTerminalDecision(current)) return current;
  if (current !== undefined && (result as { decision?: string }).decision === ALLOW) return current;
  return result;
}

export function validateDecision(name: string, result: unknown): void {
  const values = DECISION_VALUES[name];
  if (!values || result === undefined) return;
  const value = result as Record<string, unknown> | null;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof value.decision !== "string" ||
    !values.includes(value.decision) ||
    (value.reason !== undefined && typeof value.reason !== "string")
  )
    fail(INVALID_HOOK_RESULT, "Unsupported decision for " + name);
  if (value.decision === "select") {
    const model = value.model as Record<string, unknown> | null;
    if (
      !model ||
      typeof model !== "object" ||
      Array.isArray(model) ||
      typeof model.providerId !== "string" ||
      !model.providerId.trim() ||
      typeof model.modelId !== "string" ||
      !model.modelId.trim() ||
      (model.connectionId !== undefined &&
        (typeof model.connectionId !== "string" || !model.connectionId.trim()))
    )
      fail(INVALID_HOOK_RESULT, "Model selection requires model identity");
  }
  if (value.decision === "suspend") {
    if (
      ["definitionId", "pluginId"].some(
        (key) =>
          typeof value[key] !== "string" || !(value[key] as string).trim(),
      ) ||
      !Number.isInteger(value.definitionVersion) ||
      (value.definitionVersion as number) < 1
    )
      fail(
        INVALID_HOOK_RESULT,
        "Suspension requires a registered interruption identity",
      );
    try {
      assertJson(value.payload);
    } catch {
      fail(INVALID_HOOK_RESULT, "Suspension payload must be JSON");
    }
  }
}
