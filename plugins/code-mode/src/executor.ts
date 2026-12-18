import type { JsonValue } from "@tessar/core";

/** Keyed by tool path, `<namespace>.<toolName>`. */
export type CodeFunctions = Readonly<Record<string, (input: JsonValue) => Promise<JsonValue>>>;

export type ExecuteResult =
  | { result: JsonValue; logs: string[] }
  | { error: { name: string; message: string; line?: number }; logs: string[] };

/**
 * Runs a script that calls each of `fns` as `<namespace>.<toolName>(input)`, splitting its path at the first dot. It must stop the script and release its resources when
 * `signal` aborts, and should then reject with `signal.reason`.
 */
export interface CodeExecutor {
  execute(code: string, fns: CodeFunctions, signal: AbortSignal): Promise<ExecuteResult>;
}
