import { createTool, TessarError, ToolMessage, ToolSuspension, type EffectDefinition, type JsonObject, type JsonValue, type Tool } from "@tessar/core";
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
const CODE_REPLAY_DIVERGED = "CodeReplayDiverged";
const CODE_APPROVAL_DECLINED = "CodeApprovalDeclined";
const COMMIT_CONFLICT = "CommitConflict";
const APPROVAL_RESPONSE = z.object({ approved: z.boolean() }).strict();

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

/** What a journaled call stores: its value, or a point where it needs a person. */
type Marker =
  | { $codeModeApproval: true; invalidResponse?: string }
  | { $codeModeSuspended: JsonValue; invalidResponse?: string };
type Stored = { value: JsonValue } | Marker;

/** The `run_code` suspension payload, for the application's approval UI. */
export type CodeModePending =
  | { tool: string; input: JsonValue; kind: "approval"; invalidResponse?: string }
  | { tool: string; input: JsonValue; kind: "suspension"; payload: JsonValue; resumeSchema: JsonObject; invalidResponse?: string };

// Aborts the run when a call needs a person; the run returns a ToolSuspension with the payload.
class PendingCall extends Error {
  constructor(readonly payload: CodeModePending) {
    super("run_code is waiting for a person to answer.");
  }
}

function pendingPayload(tool: Tool, input: JsonValue, marker: Marker): CodeModePending {
  const invalid = marker.invalidResponse === undefined ? {} : { invalidResponse: marker.invalidResponse };
  if ("$codeModeApproval" in marker) return { tool: tool.name, input, kind: "approval", ...invalid };
  return { tool: tool.name, input, kind: "suspension", payload: marker.$codeModeSuspended, resumeSchema: tool.resumeJsonSchema, ...invalid };
}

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

export function buildRunCode(options: CodeModeOptions, journal?: CallJournal): Tool {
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
  const approval = new Set(requireApproval);
  // Only runs that can pause pay for two storage writes per call.
  const journaled = journal !== undefined
    && (approval.size > 0 || tools.some((tool) => tool.resume !== undefined || tool.resumeSchema !== undefined));

  /** Runs the script; `response` answers the call the previous run stopped at. */
  async function run(code: string, context: ToolExecutionContext, response?: { value: JsonValue }): Promise<ExecuteResult | ToolSuspension> {
    if (size(code) > MAX_VALUE_LENGTH) return failure(tooLarge("The code"), []);
    // Aborted with a TessarCodeModeError on timeout, an oversized value, decline or divergence, which becomes the result,
    // or with a PendingCall, which becomes the suspension.
    const stop = new AbortController();
    const signal = AbortSignal.any([context.signal, stop.signal]);
    const end = (error: Error): never => {
      stop.abort(error);
      throw error;
    };
    const diverged = (message: string) => new TessarCodeModeError(
      CODE_REPLAY_DIVERGED,
      `${message} Scripts that pause must call tools in a fixed order with fixed inputs.`,
    );
    let held = response;
    let seq = 0;
    let queue: Promise<unknown> = Promise.resolve();

    // Runs one journal step: the stored outcome when the key has one, otherwise `work`.
    const step = async (key: string, name: string, input: JsonValue, work: () => Promise<Stored>): Promise<Stored> => {
      const unbind = journal!.bind(key, work as () => Promise<JsonValue>);
      try {
        return await context.effects.execute(journal!.effect, { name, input }, { key }) as Stored;
      } catch (error) {
        if (TessarError.isInstance(error) && error.code === COMMIT_CONFLICT)
          end(diverged(`The call to ${name} has a different input than when the run paused.`));
        throw error;
      } finally {
        unbind();
      }
    };
    const toStored = (result: unknown): Stored => {
      if (result instanceof ToolSuspension) return { $codeModeSuspended: result.payload };
      return { value: result instanceof ToolMessage ? toolValue(result) : result as JsonValue };
    };
    // Applies the held response to the call that needs a person.
    const answer = async (tool: Tool, input: unknown, inner: ToolExecutionContext, marker: Marker): Promise<Stored> => {
      const value = held!.value;
      held = undefined;
      if ("$codeModeApproval" in marker) {
        const parsed = APPROVAL_RESPONSE.safeParse(value);
        if (!parsed.success) return { $codeModeApproval: true, invalidResponse: z.prettifyError(parsed.error) };
        if (!parsed.data.approved) end(new TessarCodeModeError(CODE_APPROVAL_DECLINED, `The call to ${tool.name} was declined.`));
        return toStored(await tool.execute(input, inner));
      }
      const parsed = tool.resumeSchema === undefined ? { success: true as const, data: value } : tool.resumeSchema.safeParse(value);
      if (!parsed.success) return { ...marker, invalidResponse: z.prettifyError(parsed.error) };
      return toStored(tool.resume === undefined ? parsed.data : await tool.resume(parsed.data, input, inner));
    };
    // Every call before the one the run paused at was journaled, so a call with no stored outcome while a response is held means divergence.
    const journaledCall = async (tool: Tool, n: number, raw: JsonValue, input: unknown, inner: ToolExecutionContext): Promise<JsonValue> => {
      const base = `${context.toolExecutionId}:${n}`;
      let stored = await step(base, tool.name, raw, async () => {
        if (held !== undefined) end(diverged(`The script made a call to ${tool.name} that it did not make before pausing.`));
        return approval.has(tool.name) ? { $codeModeApproval: true } : toStored(await tool.execute(input, inner));
      });
      for (let r = 0; !("value" in stored); r++) {
        if (held === undefined) end(new PendingCall(pendingPayload(tool, raw, stored)));
        const marker = stored;
        stored = await step(`${base}:resume:${r}`, tool.name, raw, () => answer(tool, input, inner, marker));
      }
      return stored.value;
    };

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
      const parsed = tool.schema.parse(input);
      let value: JsonValue;
      if (journaled) value = await journaledCall(tool, n, input, parsed, inner);
      else {
        const message = await tool.execute(parsed, inner);
        if (message instanceof ToolSuspension)
          throw new Error(`${tool.name} needs a person to continue; approval in scripts needs CodeModePlugin.`);
        value = toolValue(message);
      }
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
    const settled = await executor.execute(code, fns, signal).then(
      (outcome) => ({ outcome }),
      (error: unknown) => ({ error }),
    );
    clearTimeout(timer);
    const reason: unknown = stop.signal.reason;
    stop.abort(new Error("run_code finished before this call completed."));
    // Journal writes commit run_code's execution, so let the aborted call settle first.
    if (journaled) await queue;

    // The run's own stop wins however the executor settled, unless the caller aborted.
    if (!context.signal.aborted) {
      if (reason instanceof PendingCall) return new ToolSuspension(reason.payload as JsonValue);
      if (reason instanceof TessarCodeModeError) return failure(reason, []);
    }
    if ("error" in settled) throw settled.error;
    let outcome = settled.outcome;
    if (held !== undefined)
      outcome = failure(diverged("The script did not reach the call it paused at."), outcome.logs);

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
    // Core passes the raw response, not the payload; the journal finds the call it answers.
    resume: (response, { code }, context) => run(code, context, { value: response }),
  });
}
