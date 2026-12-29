import { createTool, BeavoryError, ToolMessage, ToolSuspension, type EffectDefinition, type JsonObject, type JsonValue, type Tool } from "@beavory/core";
import type { ToolExecutionContext } from "@beavory/core/tool";
import type { Sandbox } from "@beavory/sandbox";
import vm from "node:vm";
import { z } from "zod";
import { CALL_EFFECT_ID } from "./journal.js";
import { IDENTIFIER, renderNamespaceDeclaration, renderToolDeclaration, runCodeDescription } from "./declarations.js";
import { invalidConfiguration, BeavoryCodeModeError } from "./errors.js";
import type { CodeExecutor, CodeFunctions, ExecuteResult } from "./executor.js";
import { spawnNode } from "./host-process.js";
import type { SandboxForScope, ScopedSandboxes } from "./scoped-sandboxes.js";
import { KeywordToolSearch, type ToolSearch, type ToolSearchEntry } from "./search.js";
import { StdioExecutor } from "./stdio-executor.js";

export const CODEMODE = "codemode";
const DEFAULT_TIMEOUT_MS = 60_000;
const SEARCH_RESULT_LIMIT = 10;
// Search runs on the host, synchronously for KeywordToolSearch, so a huge query could block it past the timeout.
const MAX_QUERY_LENGTH = 1000;
// Core's `engine/trial-symbol.ts`: a trial (an evaluation) on the execution context answers the inner tools instead of running them.
const TRIAL = Symbol.for("beavory.agentTrial");
interface Trial {
  tool(call: { tool: string; arguments: JsonValue; parent: string }, run: () => Promise<unknown>): Promise<unknown>;
}
const SEARCH = `${CODEMODE}.search`;
const DESCRIBE = `${CODEMODE}.describe`;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_VALUE_LENGTH = 1_000_000;
const LOGS_DROPPED_MARKER = "[earlier console output dropped]";
// Console progress sends gathered lines once they reach this length as JSON, or after this delay, so stream consumers get few events.
const LOG_PIECE_LENGTH = 8 * 1024;
const LOG_DELAY_MS = 100;
const NODE = "node";
const CODE_TIMEOUT = "CodeTimeout";
const CODE_VALUE_TOO_LARGE = "CodeValueTooLarge";
const UNSUPPORTED_TOOL_RESULT = "UnsupportedToolResult";
const CODE_REPLAY_DIVERGED = "CodeReplayDiverged";
const CODE_APPROVAL_DECLINED = "CodeApprovalDeclined";
const COMMIT_CONFLICT = "CommitConflict";
// Namespaces become script globals, so they cannot shadow the script's own globals or be words a declaration cannot use.
const RESERVED_NAMESPACES = new Set([CODEMODE, "console", "__proto__"]);
const CONTEXT_GLOBALS = new Set(Object.getOwnPropertyNames(vm.runInNewContext("globalThis")));
const RESERVED_WORDS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum",
  "export", "extends", "false", "finally", "for", "function", "if", "implements", "import", "in", "instanceof", "interface",
  "let", "new", "null", "package", "private", "protected", "public", "return", "static", "super", "switch", "this", "throw",
  "true", "try", "typeof", "var", "void", "while", "with", "yield",
]);
const APPROVAL_RESPONSE = z.object({ approved: z.boolean() }).strict();
const CALL_STATUS = { started: "started", completed: "completed", failed: "failed" } as const;
const LOGS = z.array(z.string());
// Progress `codemode` emits around each inner call that runs (a replayed call emits none), and for console lines.
type Progress =
  | { tool: string; seq: number; status: (typeof CALL_STATUS)[keyof typeof CALL_STATUS] }
  | { tool: string; seq: number; progress: JsonValue }
  | { logs: string[] };
// Annotated so the declared types (core's JsonValue) are what ToolMap shows, not Zod's JSON type.
const PROGRESS: z.ZodType<Progress> = z.union([
  z.object({ tool: z.string(), seq: z.number(), status: z.enum(Object.values(CALL_STATUS)) }),
  z.object({ tool: z.string(), seq: z.number(), progress: z.json() }),
  z.object({ logs: LOGS }),
]);
// ExecuteResult: what the script returned, or why it failed, with its console output.
const OUTPUT: z.ZodType<ExecuteResult> = z.union([
  z.object({ result: z.json(), logs: LOGS }),
  z.object({ error: z.object({ name: z.string(), message: z.string(), line: z.number().optional() }), logs: LOGS }),
]);
// Passes the execution context through, null when the Agent has none; each inner tool parses it with its own contextSchema.
const EXECUTION_CONTEXT = z.record(z.string(), z.json()).nullable();
// The CodeModePending payload of a suspended run.
const PENDING: z.ZodType<CodeModePending> = z.union([
  z.object({ tool: z.string(), input: z.json(), kind: z.literal("approval"), invalidResponse: z.string().optional() }),
  z.object({
    tool: z.string(), input: z.json(), kind: z.literal("suspension"), payload: z.json(),
    responseJsonSchema: z.record(z.string(), z.json()), invalidResponse: z.string().optional(),
  }),
]);

export interface CodeModeOptions {
  /** Namespace to its tools; a script calls a tool as `<namespace>.<toolName>(input)`, its path. */
  tools: Readonly<Record<string, readonly Tool[]>>;
  /** Paths (`<namespace>.<toolName>`) of the tools whose calls need a person's approval. */
  requireApproval?: readonly string[];
  /** Paths whose declarations always appear in the description, so the model can call them without searching. */
  pinned?: readonly string[];
  /** Ranks tools for `codemode.search`; defaults to a new KeywordToolSearch. */
  search?: ToolSearch;
  timeoutMs?: number;
  transformResult?: (result: JsonValue) => JsonValue;
  /** Runs scripts with this sandbox's `node`; without one they run in a Node child on the host. A function gives each scope, such as a user, a sandbox of its own; the plugin closes those. */
  sandbox?: Sandbox | SandboxForScope;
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

/** The `codemode` suspension payload, for the application's approval UI. */
export type CodeModePending =
  | { tool: string; input: JsonValue; kind: "approval"; invalidResponse?: string }
  | { tool: string; input: JsonValue; kind: "suspension"; payload: JsonValue; responseJsonSchema: JsonObject; invalidResponse?: string };

// Aborts the run when a call needs a person; the run returns a ToolSuspension with the payload.
class PendingCall extends Error {
  constructor(readonly payload: CodeModePending) {
    super("codemode is waiting for a person to answer.");
  }
}

function pendingPayload(path: string, tool: Tool, input: JsonValue, marker: Marker): CodeModePending {
  const invalid = marker.invalidResponse === undefined ? {} : { invalidResponse: marker.invalidResponse };
  if ("$codeModeApproval" in marker) return { tool: path, input, kind: "approval", ...invalid };
  return { tool: path, input, kind: "suspension", payload: marker.$codeModeSuspended, responseJsonSchema: tool.responseJsonSchema, ...invalid };
}

type Completion = Awaited<ReturnType<Tool["execute"]>>;
/** Runs an inner tool and returns its message, its suspension or, answered by a trial, its value. */
type Perform = (run: () => Promise<Completion>) => Promise<unknown>;

function size(value: unknown): number {
  return JSON.stringify(value)?.length ?? 0;
}

function tooLarge(what: string): BeavoryCodeModeError {
  return new BeavoryCodeModeError(
    CODE_VALUE_TOO_LARGE,
    `${what} is longer than ${MAX_VALUE_LENGTH} characters as JSON. Return less, or write the data somewhere and pass a reference.`,
  );
}

// The executor reports a rejected call by error name, so the script sees the code as `name`.
function scriptError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name });
}

function failure(error: unknown, logs: string[]): ExecuteResult {
  if (error instanceof BeavoryCodeModeError) return { error: { name: error.code, message: error.message }, logs };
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

/** Reports console lines until they would pass the cap the returned logs have; later lines reach only the result. */
function logProgress(report: (progress: Progress) => void) {
  // The length of the reported lines as one JSON array: its brackets, less the comma the first line does not need.
  let used = 1;
  let full = false;
  let pending: string[] = [];
  let pendingLength = 0;
  let timer: NodeJS.Timeout | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (pending.length) report({ logs: pending });
    pending = [];
    pendingLength = 0;
  };
  return {
    add(text: string): void {
      if (full) return;
      const length = size(text) + 1;
      if (used + length > MAX_VALUE_LENGTH) {
        full = true;
        flush();
        return;
      }
      used += length;
      pending.push(text);
      pendingLength += length;
      if (pendingLength >= LOG_PIECE_LENGTH) flush();
      else timer ??= setTimeout(flush, LOG_DELAY_MS);
    },
    flush,
    end(): void {
      full = true;
      flush();
    },
  };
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

// Keys every tool by its path, `<namespace>.<toolName>`; a path splits at its first dot.
function toolsByPath(tools: CodeModeOptions["tools"]): Map<string, Tool> {
  if (typeof tools !== "object" || tools === null || Array.isArray(tools)) invalidConfiguration("tools must map namespaces to tools");
  const namespaces = Object.entries(tools);
  if (namespaces.length === 0) invalidConfiguration("tools must have at least one namespace");
  const byPath = new Map<string, Tool>();
  for (const [namespace, list] of namespaces) {
    if (!IDENTIFIER.test(namespace) || RESERVED_WORDS.has(namespace) || RESERVED_NAMESPACES.has(namespace) || CONTEXT_GLOBALS.has(namespace))
      invalidConfiguration(`Namespace ${JSON.stringify(namespace)} must be an identifier that is not reserved or already a script global`);
    if (!Array.isArray(list) || list.length === 0) invalidConfiguration(`Namespace ${namespace} must list at least one tool`);
    for (const tool of list) {
      const path = `${namespace}.${tool.name}`;
      if (byPath.has(path)) invalidConfiguration(`Namespace ${namespace} has more than one tool named ${tool.name}`);
      byPath.set(path, tool);
    }
  }
  return byPath;
}

/**
 * `codemode.search` and `codemode.describe`. They only read configuration, so they are neither journaled nor reported
 * as tool calls. A custom search cannot add tools or change their description or approval.
 */
function discoveryFunctions(tools: CodeModeOptions["tools"], byPath: ReadonlyMap<string, Tool>, approval: ReadonlySet<string>, toolSearch: ToolSearch): CodeFunctions {
  // Built once, so a search that caches per entries array (KeywordToolSearch) indexes once.
  const entries: ToolSearchEntry[] = [...byPath].map(([path, tool]) => ({
    path,
    namespace: path.slice(0, path.indexOf(".")),
    name: tool.name,
    description: tool.description,
    inputJsonSchema: tool.inputJsonSchema,
    ...(tool.outputJsonSchema === undefined ? {} : { outputJsonSchema: tool.outputJsonSchema }),
  }));
  const namespaces = new Map(Object.entries(tools));
  return {
    [SEARCH]: async (query) => {
      if (typeof query !== "string") throw new TypeError(`${SEARCH}(query) takes a string, for example ${SEARCH}("list events").`);
      if (query.length > MAX_QUERY_LENGTH) throw new Error(`${SEARCH} query is longer than ${MAX_QUERY_LENGTH} characters.`);
      if (query.trim() === "") return { results: [], total: 0, truncated: false };
      const best = new Map<string, number>();
      for (const { path, score } of await toolSearch.search(query, entries))
        if (byPath.has(path) && Number.isFinite(score) && score > (best.get(path) ?? -Infinity)) best.set(path, score);
      const ranked = [...best].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0));
      return {
        results: ranked.slice(0, SEARCH_RESULT_LIMIT).map(([path, score]) => ({
          path,
          description: byPath.get(path)!.description,
          ...(approval.has(path) ? { requiresApproval: true } : {}),
          score,
        })),
        total: ranked.length,
        truncated: ranked.length > SEARCH_RESULT_LIMIT,
      };
    },
    [DESCRIBE]: async (target) => {
      if (typeof target !== "string") throw new TypeError(`${DESCRIBE}(pathOrNamespace) takes a string, for example ${DESCRIBE}("calendar").`);
      if (target.length > MAX_QUERY_LENGTH) throw new Error(`${DESCRIBE} target is longer than ${MAX_QUERY_LENGTH} characters.`);
      const list = namespaces.get(target);
      if (list !== undefined) return renderNamespaceDeclaration(target, list, approval);
      const tool = byPath.get(target);
      if (tool !== undefined) return renderToolDeclaration(target, tool, approval.has(target));
      return `${JSON.stringify(target)} not found. Use ${SEARCH}(query).`;
    },
  };
}

/** The `codemode` tool. Without CodeModePlugin, scripts cannot pause for approval. */
export function createRunCode(options: CodeModeOptions): Tool {
  if (options.requireApproval !== undefined && options.requireApproval.length > 0)
    invalidConfiguration("requireApproval needs CodeModePlugin, which journals calls so a run can pause and replay");
  if (typeof options.sandbox === "function")
    invalidConfiguration("A sandbox function needs CodeModePlugin, which knows whose call it is; pass one sandbox");
  return buildRunCode(options);
}

/** `executor` replaces the Node child in tests; `sandboxes` serves a `sandbox` function. */
export function buildRunCode(options: CodeModeOptions, journal?: CallJournal, executor?: CodeExecutor, sandboxes?: ScopedSandboxes) {
  const { tools, requireApproval = [], pinned = [], search = new KeywordToolSearch(), timeoutMs = DEFAULT_TIMEOUT_MS, transformResult } = options;
  const byPath = toolsByPath(tools);
  for (const path of requireApproval)
    if (!byPath.has(path)) invalidConfiguration(`requireApproval names ${path}, which is not a tool path in tools`);
  for (const path of pinned)
    if (!byPath.has(path)) invalidConfiguration(`pinned names ${path}, which is not a tool path in tools`);
  if (new Set(pinned).size !== pinned.length) invalidConfiguration("pinned names a path more than once");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)
    invalidConfiguration(`timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
  if ("executor" in options) invalidConfiguration("executor was removed; pass sandbox to run scripts in a sandbox");
  const { sandbox } = options;
  if (sandbox !== undefined && typeof sandbox !== "function" && typeof sandbox?.spawn !== "function")
    invalidConfiguration("sandbox must have a spawn function");
  const inSandbox = (sandbox: Sandbox) => new StdioExecutor((args) => sandbox.spawn(NODE, { args }));
  const runner = executor ?? (sandbox === undefined || typeof sandbox === "function"
    ? new StdioExecutor(async (args) => spawnNode(args))
    : inSandbox(sandbox));
  const approval = new Set(requireApproval);
  const canPause = approval.size > 0 || [...byPath.values()].some((tool) => tool.resume !== undefined || tool.responseSchema !== undefined);
  const discovery = discoveryFunctions(tools, byPath, approval, search);

  /** Runs the script; `response` answers the call the previous run stopped at. */
  async function run(runner: CodeExecutor, code: string, context: ToolExecutionContext<typeof EXECUTION_CONTEXT>, response?: { value: JsonValue }): Promise<ExecuteResult | ToolSuspension> {
    if (size(code) > MAX_VALUE_LENGTH) return failure(tooLarge("The code"), []);
    // Only runs that can pause pay for two storage writes per call. A resume always replays its journal, even when the
    // configuration changed since the pause and no tool can pause any more, so completed calls do not run again.
    const journaled = journal !== undefined && (canPause || response !== undefined);
    // Aborted with a BeavoryCodeModeError on timeout, an oversized value, decline or divergence, which becomes the result,
    // or with a PendingCall, which becomes the suspension.
    const stop = new AbortController();
    const signal = AbortSignal.any([context.signal, stop.signal]);
    const end = (error: Error): never => {
      stop.abort(error);
      throw error;
    };
    const diverged = (message: string) => new BeavoryCodeModeError(
      CODE_REPLAY_DIVERGED,
      `${message} Scripts that pause must call tools in a fixed order with fixed inputs.`,
    );
    let held = response;
    const consoleLines = logProgress((value) => context.progress(value));
    // Lines written before a call's progress are sent first, so a UI shows them in order.
    const progress = (value: Progress) => {
      consoleLines.flush();
      context.progress(value);
    };
    let seq = 0;
    let queue: Promise<unknown> = Promise.resolve();

    // Runs one journal step: the stored outcome when the key has one, otherwise `work`.
    const step = async (key: string, name: string, input: JsonValue, work: () => Promise<Stored>): Promise<Stored> => {
      const unbind = journal!.bind(key, work as () => Promise<JsonValue>);
      try {
        return await context.effects.execute(journal!.effect, { name, input }, { key }) as Stored;
      } catch (error) {
        if (BeavoryError.isInstance(error) && error.code === COMMIT_CONFLICT)
          end(diverged(`The call to ${name} has a different input than when the run paused.`));
        throw error;
      } finally {
        unbind();
      }
    };
    // Runs an inner tool, reporting its status through codemode's progress.
    const track = async <T>(path: string, n: number, work: () => Promise<T>): Promise<T> => {
      const status = (status: (typeof CALL_STATUS)[keyof typeof CALL_STATUS]) => progress({ tool: path, seq: n, status });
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
    const capped = (path: string, value: JsonValue): JsonValue => {
      if (size(value) > MAX_VALUE_LENGTH) end(tooLarge(`The result of ${path}`));
      return value;
    };
    // Checks the cap before the journal stores anything, so an oversized result is never persisted.
    // The wrappers return the message with the validated value; a script sees the message.
    // Like the engine: a suspension inner.suspend did not build is checked here, so a tool without a responseSchema fails.
    const built = new WeakSet<ToolSuspension>();
    const unwrapped = (tool: Tool, completion: Completion) =>
      completion instanceof ToolSuspension
        ? built.has(completion) ? completion : new ToolSuspension(tool.checkPayload(completion.payload))
        : completion.message;
    const toStored = (path: string, result: unknown): Stored => {
      if (result instanceof ToolSuspension) return { $codeModeSuspended: result.payload };
      return { value: capped(path, result instanceof ToolMessage ? toolValue(result) : result as JsonValue) };
    };
    // Applies the held response to the call that needs a person.
    const answer = async (path: string, tool: Tool, n: number, input: unknown, inner: ToolExecutionContext, perform: Perform, marker: Marker): Promise<Stored> => {
      const value = held!.value;
      held = undefined;
      if ("$codeModeApproval" in marker) {
        const parsed = APPROVAL_RESPONSE.safeParse(value);
        if (!parsed.success) return { $codeModeApproval: true, invalidResponse: z.prettifyError(parsed.error) };
        if (!parsed.data.approved) end(new BeavoryCodeModeError(CODE_APPROVAL_DECLINED, `The call to ${path} was declined.`));
        return track(path, n, async () => toStored(path, await perform(() => tool.execute(input, inner))));
      }
      // A suspension is stored only after checkPayload, which requires a responseSchema; one removed since the pause cannot check the answer.
      if (tool.responseSchema === undefined) invalidConfiguration(`${path} has no responseSchema, so its answer cannot be checked.`);
      const parsed = tool.responseSchema.safeParse(value);
      if (!parsed.success) return { ...marker, invalidResponse: z.prettifyError(parsed.error) };
      const resume = tool.resume;
      if (resume === undefined) return toStored(path, await tool.checkResult(parsed.data));
      return track(path, n, async () => toStored(path, await perform(() => resume(parsed.data, input, inner))));
    };
    // Every call before the one the run paused at was journaled, so a call with no stored outcome while a response is held means divergence.
    const journaledCall = async (path: string, tool: Tool, n: number, raw: JsonValue, input: unknown, inner: ToolExecutionContext, perform: Perform): Promise<JsonValue> => {
      const base = `${context.toolExecutionId}:${n}`;
      let stored = await step(base, path, raw, async () => {
        if (held !== undefined) end(diverged(`The script made a call to ${path} that it did not make before pausing.`));
        if (approval.has(path)) return { $codeModeApproval: true };
        return track(path, n, async () => toStored(path, await perform(() => tool.execute(input, inner))));
      });
      for (let r = 0; !("value" in stored); r++) {
        if (held === undefined) end(new PendingCall(pendingPayload(path, tool, raw, stored)));
        const marker = stored;
        stored = await step(`${base}:resume:${r}`, path, raw, () => answer(path, tool, n, input, inner, perform, marker));
      }
      return stored.value;
    };

    const call = async (path: string, tool: Tool, n: number, input: JsonValue): Promise<JsonValue> => {
      signal.throwIfAborted();
      if (size(input) > MAX_VALUE_LENGTH) end(tooLarge(`The input of ${path}`));
      const { progress: _outer, suspend: _suspend, context: executionContext, [TRIAL]: trial, ...base } = context as typeof context & { [TRIAL]?: Trial };
      // Like the engine's context: context and progress exist only for a tool that declares their schema.
      // Inner tools are not registry tools, so admission never checks their contextSchema; a mismatch fails this call.
      const inner = {
        ...base,
        toolExecutionId: `${context.toolExecutionId}:${n}`,
        signal,
        ...(tool.contextSchema ? { context: tool.checkContext(executionContext) } : {}),
        ...(tool.progressSchema
          ? { progress: (value: JsonValue) => progress({ tool: path, seq: n, progress: tool.checkProgress(value) }) }
          : {}),
        suspend: (payload?: JsonValue) => {
          const suspension = new ToolSuspension(tool.checkPayload(payload));
          built.add(suspension);
          return suspension;
        },
      } as ToolExecutionContext;
      const parsed = tool.inputSchema.safeParse(input);
      // The declaration shows the model what the tool takes without another round to look it up.
      if (!parsed.success)
        throw scriptError(parsed.error.name, `Invalid input for ${path}:\n${z.prettifyError(parsed.error)}\n${renderToolDeclaration(path, tool, approval.has(path))}`);
      const perform: Perform = async (run) => {
        if (!trial) return unwrapped(tool, await run());
        let real: Completion | undefined;
        const value = await trial.tool({ tool: path, arguments: input, parent: context.toolExecutionId }, async () => (real = await run()));
        return real !== undefined && value === real ? unwrapped(tool, real) : tool.checkResult(value);
      };
      // Journaled results are checked against the cap before they are stored.
      if (journaled) return journaledCall(path, tool, n, input, parsed.data, inner, perform);
      return track(path, n, async () => {
        const stored = toStored(path, await perform(() => tool.execute(parsed.data, inner)));
        // Only without a journal: a tool that can suspend makes every journaled run journaled.
        if (!("value" in stored)) throw new Error(`${path} needs a person to continue; approval in scripts needs CodeModePlugin.`);
        return stored.value;
      });
    };
    const fns: CodeFunctions = {
      ...discovery, ...Object.fromEntries([...byPath].map(([path, tool]) => [path, (input: JsonValue) => {
        const result = queue.then(() => call(path, tool, seq++, input));
        queue = result.catch(() => { });
        // A Beavory error such as InvalidData reaches the script with its code as the name.
        return result.catch((error: unknown) => {
          throw BeavoryError.isInstance(error) ? scriptError(error.code, error.message) : error;
        });
      }]))
    };

    const timer = setTimeout(
      () => stop.abort(new BeavoryCodeModeError(CODE_TIMEOUT, `The script ran longer than ${timeoutMs} ms.`)),
      timeoutMs,
    );
    // A replay reruns the script: lines written before it reaches the call it paused at were reported by the earlier run.
    const log = (text: string) => {
      if (held === undefined) consoleLines.add(text);
    };
    const settled = await runner.execute(code, fns, signal, log).then(
      (outcome) => ({ outcome }),
      (error: unknown) => ({ error }),
    );
    clearTimeout(timer);
    consoleLines.end();
    const reason: unknown = stop.signal.reason;
    stop.abort(new Error("codemode finished before this call completed."));
    // Journal writes commit codemode's execution, so let the aborted call settle first.
    if (journaled) await queue;

    // The run's own stop wins however the executor settled, unless the caller aborted.
    if (!context.signal.aborted) {
      if (reason instanceof PendingCall) return context.suspend(reason.payload as JsonValue);
      if (reason instanceof BeavoryCodeModeError) return failure(reason, []);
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

  // The sandbox of a scope starts before the run, so its start does not count against timeoutMs.
  const start = (code: string, context: ToolExecutionContext<typeof EXECUTION_CONTEXT>, response?: { value: JsonValue }) =>
    sandboxes
      ? sandboxes.use(context.toolExecutionId, context.signal, (sandbox) => run(inSandbox(sandbox), code, context, response))
      : run(runner, code, context, response);

  const tool = createTool({
    name: CODEMODE,
    description: runCodeDescription(tools, approval, pinned),
    inputSchema: schema,
    outputSchema: OUTPUT,
    contextSchema: EXECUTION_CONTEXT,
    progressSchema: PROGRESS,
    payloadSchema: PENDING,
    // Whatever the paused call's own responseSchema accepts; the journal checks it against that call.
    responseSchema: z.json(),
    execute: ({ code }, context) => start(code, context),
    // Core passes the raw response, not the payload; the journal finds the call it answers.
    resume: (response, { code }, context) => start(code, context, { value: response }),
  });
  Object.assign(tool, { [TRIAL]: { paths: [...byPath.keys()], storedCalls } });
  return tool;
}

/** What the journal has of the calls of one execution, for an evaluation that repeats it; only runs that can pause are journaled. */
function storedCalls(pluginStates: readonly { namespace: string; data: JsonValue }[], toolExecutionId: string) {
  const records = pluginStates.filter(({ namespace }) => namespace === `$effect:${CALL_EFFECT_ID}`)
    .flatMap(({ data }) => Object.entries(data as unknown as Record<string, { input: { name: string; input: JsonObject }; output?: Stored; error?: { message: string } }>));
  return records.flatMap(([key, { input: { name: tool, input }, output, error }]): { tool: string; arguments: JsonObject; output?: JsonValue; error?: string }[] => {
    if (!key.startsWith(`${toolExecutionId}:`)) return [];
    if (error) return [{ tool, arguments: input, error: error.message }];
    // A call that needed a person has its value under a later key.
    return output && "value" in output ? [{ tool, arguments: input, output: output.value }] : [];
  });
}
