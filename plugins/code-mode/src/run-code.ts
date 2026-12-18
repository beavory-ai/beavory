import { createTool, TessarError, ToolMessage, ToolSuspension, type EffectDefinition, type JsonObject, type JsonValue, type Tool } from "@tessar/core";
import type { ToolExecutionContext } from "@tessar/core/tool";
import type { Sandbox } from "@tessar/sandbox";
import { z } from "zod";
import { runCodeDescription } from "./declarations.js";
import { invalidConfiguration, TessarCodeModeError } from "./errors.js";
import type { CodeExecutor, CodeFunctions, ExecuteResult } from "./executor.js";
import { spawnNode } from "./host-process.js";
import { StdioExecutor } from "./stdio-executor.js";

export const RUN_CODE = "run_code";
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_VALUE_LENGTH = 1_000_000;
const LOGS_DROPPED_MARKER = "[earlier console output dropped]";
const NODE = "node";
const CODE_TIMEOUT = "CodeTimeout";
const CODE_VALUE_TOO_LARGE = "CodeValueTooLarge";
const UNSUPPORTED_TOOL_RESULT = "UnsupportedToolResult";
const CODE_REPLAY_DIVERGED = "CodeReplayDiverged";
const CODE_APPROVAL_DECLINED = "CodeApprovalDeclined";
const COMMIT_CONFLICT = "CommitConflict";
const APPROVAL_RESPONSE = z.object({ approved: z.boolean() }).strict();
// Progress `run_code` emits around each inner call that runs; a replayed call emits none.
const CALL_STATUS = { started: "started", completed: "completed", failed: "failed" } as const;

export interface CodeModeOptions {
  tools: readonly Tool[];
  requireApproval?: readonly string[];
  timeoutMs?: number;
  transformResult?: (result: JsonValue) => JsonValue;
  /** Runs scripts with this sandbox's `node`; without one they run in a Node child on the host. */
  sandbox?: Sandbox;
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

/** `executor` replaces the Node child in tests. */
export function buildRunCode(options: CodeModeOptions, journal?: CallJournal, executor?: CodeExecutor): Tool {
  const { tools, requireApproval = [], timeoutMs = DEFAULT_TIMEOUT_MS, transformResult } = options;
  if (!Array.isArray(tools) || tools.length === 0) invalidConfiguration("tools must list at least one tool");
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  if (byName.size !== tools.length) invalidConfiguration("tools must have unique names");
  for (const name of requireApproval)
    if (!byName.has(name)) invalidConfiguration(`requireApproval names ${name}, which is not in tools`);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)
    invalidConfiguration(`timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
  if ("executor" in options) invalidConfiguration("executor was removed; pass sandbox to run scripts in a sandbox");
  const { sandbox } = options;
  if (sandbox !== undefined && typeof sandbox?.spawn !== "function") invalidConfiguration("sandbox must have a spawn function");
  const runner = executor ?? new StdioExecutor(sandbox === undefined
    ? async (args) => spawnNode(args)
    : (args) => sandbox.spawn(NODE, { args }));
  const approval = new Set(requireApproval);
  const canPause = approval.size > 0 || tools.some((tool) => tool.resume !== undefined || tool.resumeSchema !== undefined);

  /** Runs the script; `response` answers the call the previous run stopped at. */
  async function run(code: string, context: ToolExecutionContext, response?: { value: JsonValue }): Promise<ExecuteResult | ToolSuspension> {
    if (size(code) > MAX_VALUE_LENGTH) return failure(tooLarge("The code"), []);
    // Only runs that can pause pay for two storage writes per call. A resume always replays its journal, even when the
    // configuration changed since the pause and no tool can pause any more, so completed calls do not run again.
    const journaled = journal !== undefined && (canPause || response !== undefined);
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
    // Runs an inner tool, reporting its status through run_code's emit.
    const track = async <T>(tool: Tool, n: number, work: () => Promise<T>): Promise<T> => {
      const status = (status: string) => context.emit({ tool: tool.name, seq: n, status });
      status(CALL_STATUS.started);
      try {
        const result = await work();
        status(CALL_STATUS.completed);
        return result;
      } catch (error) {
        status(CALL_STATUS.failed);
        throw error;
      }
    };
    const capped = (tool: Tool, value: JsonValue): JsonValue => {
      if (size(value) > MAX_VALUE_LENGTH) end(tooLarge(`The result of ${tool.name}`));
      return value;
    };
    // Checks the cap before the journal stores anything, so an oversized result is never persisted.
    const toStored = (tool: Tool, result: unknown): Stored => {
      if (result instanceof ToolSuspension) return { $codeModeSuspended: result.payload };
      return { value: capped(tool, result instanceof ToolMessage ? toolValue(result) : result as JsonValue) };
    };
    // Applies the held response to the call that needs a person.
    const answer = async (tool: Tool, n: number, input: unknown, inner: ToolExecutionContext, marker: Marker): Promise<Stored> => {
      const value = held!.value;
      held = undefined;
      if ("$codeModeApproval" in marker) {
        const parsed = APPROVAL_RESPONSE.safeParse(value);
        if (!parsed.success) return { $codeModeApproval: true, invalidResponse: z.prettifyError(parsed.error) };
        if (!parsed.data.approved) end(new TessarCodeModeError(CODE_APPROVAL_DECLINED, `The call to ${tool.name} was declined.`));
        return track(tool, n, async () => toStored(tool, await tool.execute(input, inner)));
      }
      const parsed = tool.resumeSchema === undefined ? { success: true as const, data: value } : tool.resumeSchema.safeParse(value);
      if (!parsed.success) return { ...marker, invalidResponse: z.prettifyError(parsed.error) };
      const resume = tool.resume;
      if (resume === undefined) return toStored(tool, parsed.data);
      return track(tool, n, async () => toStored(tool, await resume(parsed.data, input, inner)));
    };
    // Every call before the one the run paused at was journaled, so a call with no stored outcome while a response is held means divergence.
    const journaledCall = async (tool: Tool, n: number, raw: JsonValue, input: unknown, inner: ToolExecutionContext): Promise<JsonValue> => {
      const base = `${context.toolExecutionId}:${n}`;
      let stored = await step(base, tool.name, raw, async () => {
        if (held !== undefined) end(diverged(`The script made a call to ${tool.name} that it did not make before pausing.`));
        if (approval.has(tool.name)) return { $codeModeApproval: true };
        return track(tool, n, async () => toStored(tool, await tool.execute(input, inner)));
      });
      for (let r = 0; !("value" in stored); r++) {
        if (held === undefined) end(new PendingCall(pendingPayload(tool, raw, stored)));
        const marker = stored;
        stored = await step(`${base}:resume:${r}`, tool.name, raw, () => answer(tool, n, input, inner, marker));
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
      const parsed = tool.inputSchema.parse(input);
      // Journaled results are checked against the cap before they are stored.
      if (journaled) return journaledCall(tool, n, input, parsed, inner);
      return track(tool, n, async () => {
        const message = await tool.execute(parsed, inner);
        if (message instanceof ToolSuspension)
          throw new Error(journal === undefined
            ? `${tool.name} needs a person to continue; approval in scripts needs CodeModePlugin.`
            : `${tool.name} suspended, but it declares no resume or resumeSchema, so a script cannot continue it.`);
        return capped(tool, toolValue(message));
      });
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
    const settled = await runner.execute(code, fns, signal).then(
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
    inputSchema: schema,
    execute: ({ code }, context) => run(code, context),
    // Core passes the raw response, not the payload; the journal finds the call it answers.
    resume: (response, { code }, context) => run(code, context, { value: response }),
  });
}
