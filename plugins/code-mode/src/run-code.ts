import { createTool, ToolSuspension, type EffectDefinition, type JsonValue, type Tool, type ToolMessage } from "@tessar/core";
import type { ToolExecutionContext } from "@tessar/core/tool";
import { z } from "zod";
import { runCodeDescription } from "./declarations.js";
import { invalidConfiguration, TessarCodeModeError } from "./errors.js";
import type { CodeExecutor, CodeFunctions, ExecuteResult } from "./executor.js";
import { NodeProcessExecutor } from "./node-executor.js";

export const RUN_CODE = "run_code";
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_VALUE_LENGTH = 1_000_000;
const LOGS_DROPPED_MARKER = "[earlier console output dropped]";
const CODE_TIMEOUT = "CodeTimeout";
const CODE_VALUE_TOO_LARGE = "CodeValueTooLarge";
const UNSUPPORTED_TOOL_RESULT = "UnsupportedToolResult";
// Aborts the run's inner calls once the executor has settled; never surfaces as a result.
const FINISHED = Symbol("finished");

export interface CodeModeOptions {
  tools: readonly Tool[];
  requireApproval?: readonly string[];
  timeoutMs?: number;
  transformResult?: (result: JsonValue) => JsonValue;
  executor?: CodeExecutor;
}

/** Runs inner calls through core's tracked effects so a run can pause for approval and replay (CodeModePlugin). */
export interface CallJournal {
  effect: EffectDefinition;
  bind(key: string, run: () => Promise<JsonValue>): () => void;
}

const schema = z.object({ code: z.string() }).strict();

function size(value: unknown): number {
  return JSON.stringify(value)?.length ?? 0;
}

function tooLarge(what: string): TessarCodeModeError {
  return new TessarCodeModeError(
    CODE_VALUE_TOO_LARGE,
    `${what} is longer than ${MAX_VALUE_LENGTH} characters as JSON. Return less, or write the data somewhere and pass a reference.`,
  );
}

// The executor reports a rejected call by error name, so the script sees the code as `name`.
function scriptError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name });
}

function failure(error: unknown, logs: string[]): ExecuteResult {
  if (error instanceof TessarCodeModeError) return { error: { name: error.code, message: error.message }, logs };
  if (error instanceof Error) return { error: { name: error.name, message: error.message }, logs };
  return { error: { name: "Error", message: String(error) }, logs };
}

function toolValue(message: ToolMessage): JsonValue {
  const parts = message.content;
  const [first] = parts;
  if (parts.length === 1 && first?.type === "data") return first.data;
  if (parts.length > 0 && parts.every((part) => part.type === "text"))
    return parts.map((part) => (part as { text: string }).text).join("\n");
  throw scriptError(UNSUPPORTED_TOOL_RESULT, "The tool returned content other than text or JSON data, which a script cannot use.");
}

function trimLogs(logs: string[]): string[] {
  let kept = logs;
  let dropped = false;
  while (size(dropped ? [LOGS_DROPPED_MARKER, ...kept] : kept) > MAX_VALUE_LENGTH) {
    kept = kept.slice(Math.ceil(kept.length / 2));
    dropped = true;
  }
  return dropped ? [LOGS_DROPPED_MARKER, ...kept] : kept;
}

/** The `run_code` tool. Without CodeModePlugin, scripts cannot pause for approval. */
export function createRunCode(options: CodeModeOptions): Tool {
  if (options.requireApproval !== undefined && options.requireApproval.length > 0)
    invalidConfiguration("requireApproval needs CodeModePlugin, which journals calls so a run can pause and replay");
  return buildRunCode(options);
}

export function buildRunCode(options: CodeModeOptions, _journal?: CallJournal): Tool {
  const { tools, requireApproval = [], timeoutMs = DEFAULT_TIMEOUT_MS, transformResult } = options;
  if (!Array.isArray(tools) || tools.length === 0) invalidConfiguration("tools must list at least one tool");
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  if (byName.size !== tools.length) invalidConfiguration("tools must have unique names");
  for (const name of requireApproval)
    if (!byName.has(name)) invalidConfiguration(`requireApproval names ${name}, which is not in tools`);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)
    invalidConfiguration(`timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
  if (options.executor !== undefined && typeof options.executor?.execute !== "function")
    invalidConfiguration("executor must have an execute function");
  const executor = options.executor ?? new NodeProcessExecutor();

  async function run(code: string, context: ToolExecutionContext): Promise<ExecuteResult> {
    if (size(code) > MAX_VALUE_LENGTH) return failure(tooLarge("The code"), []);
    // Aborted with a TessarCodeModeError on timeout or an oversized value, which becomes the result.
    const stop = new AbortController();
    const signal = AbortSignal.any([context.signal, stop.signal]);
    const end = (error: TessarCodeModeError): never => {
      stop.abort(error);
      throw error;
    };
    let seq = 0;
    let queue: Promise<unknown> = Promise.resolve();

    const call = async (tool: Tool, n: number, input: JsonValue): Promise<JsonValue> => {
      signal.throwIfAborted();
      if (size(input) > MAX_VALUE_LENGTH) end(tooLarge(`The input of ${tool.name}`));
      const inner: ToolExecutionContext = {
        ...context,
        toolExecutionId: `${context.toolExecutionId}:${n}`,
        signal,
        emit: (progress) => context.emit({ tool: tool.name, seq: n, progress }),
        suspend: (payload) => new ToolSuspension(payload),
      };
      const message = await tool.execute(tool.schema.parse(input), inner);
      if (message instanceof ToolSuspension)
        throw new Error(`${tool.name} needs a person to continue; approval in scripts needs CodeModePlugin.`);
      const value = toolValue(message);
      if (size(value) > MAX_VALUE_LENGTH) end(tooLarge(`The result of ${tool.name}`));
      return value;
    };
    const fns: CodeFunctions = Object.fromEntries(tools.map((tool) => [tool.name, (input: JsonValue) => {
      const result = queue.then(() => call(tool, seq++, input));
      queue = result.catch(() => {});
      return result;
    }]));

    const timer = setTimeout(
      () => stop.abort(new TessarCodeModeError(CODE_TIMEOUT, `The script ran longer than ${timeoutMs} ms.`)),
      timeoutMs,
    );
    let outcome: ExecuteResult;
    try {
      outcome = await executor.execute(code, fns, signal);
    } catch (error) {
      if (!stop.signal.aborted || error !== stop.signal.reason) throw error;
      return failure(error, []);
    } finally {
      clearTimeout(timer);
      stop.abort(FINISHED);
    }

    if ("result" in outcome && size(outcome.result) > MAX_VALUE_LENGTH)
      outcome = failure(tooLarge("The returned value"), outcome.logs);
    const logs = trimLogs(outcome.logs);
    if (!("result" in outcome) || transformResult === undefined) return { ...outcome, logs };
    try {
      return { result: transformResult(outcome.result), logs };
    } catch (error) {
      return failure(error, logs);
    }
  }

  return createTool({
    name: RUN_CODE,
    description: runCodeDescription(tools),
    schema,
    execute: ({ code }, context) => run(code, context),
    // Without a journal no call suspends, so resuming just runs the script again.
    resume: (_response, { code }, context) => run(code, context),
  });
}
