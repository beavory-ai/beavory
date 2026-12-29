import {
  aggregateUsage, canonicalJson, errorInfo, ToolMessage, ToolSuspension, type Agent, type ContentPart, type ErrorInfo, type InterruptRecord, type JsonObject, type JsonValue, type MessageData,
  type ModelChunk, type ModelRef, type ModelRequest, type ModelResponse, type ModelSelection, type Scope, type StateTool, type StreamOutcome, type Tool, type UsageSummary,
} from "@beavory/core";
import { createHash } from "node:crypto";
import { checkExpected } from "./expected.js";
import { findApproval, SavedResults } from "./saved-results.js";
import type { Scorer } from "./scorer.js";
import type { SaveEvalResult } from "./store.js";
import { addUsage } from "./store-state.js";
import {
  EVAL_RESULT_STATUS, type EvalCase, type EvalCheck, type EvalReplay, type EvalScore, type EvalToolCall, type EvalWaitingFor, type SavedApproval,
} from "./types.js";

/** Core's `engine/trial-symbol.ts`: how an experiment answers the tools and models of a run. */
export const TRIAL = Symbol.for("beavory.agentTrial");
const NO_SAVED_RESULT = "This case has no saved result for the call yet";

export interface RunCaseOptions {
  agent: Agent<any, any, any>;
  evalCase: EvalCase;
  model?: ModelSelection;
  modelOptions?: JsonObject;
  /** Tools that run for real, by name or Code Mode path. */
  realTools: ReadonlySet<string>;
  scorers: readonly Scorer[];
  scope: Scope;
  /** What this result got before it waited. */
  replay: EvalReplay | null;
  signal: AbortSignal;
}
type CaseResult = Omit<SaveEvalResult, "repetition">;

/** Runs the agent on a case and scores it. Rejects only when `signal` stops it. */
export async function runCase({ agent, evalCase, model, modelOptions, realTools, scorers, scope, replay, signal }: RunCaseOptions): Promise<{ result: CaseResult; replay: EvalReplay | null }> {
  const { input, context, toolResults, approvals, expected, metadata } = evalCase;
  const startedAt = performance.now();
  const trial = new CaseTrial(toolResults, realTools, replay);
  const callSignal = AbortSignal.any([signal, trial.stop.signal]);
  Object.assign(callSignal, { [TRIAL]: trial });
  let outcome: StreamOutcome | undefined, error: unknown;
  try {
    outcome = await play(agent, input, { model, modelOptions, scope, signal: callSignal, ...(context ? { context } : {}) });
    while (outcome.status === "suspended") {
      const asked = questionOf(agent, outcome), value = trial.answer(approvals, asked);
      if (!value) {
        trial.waitForApproval(asked);
        await agent.abort(outcome.streamId);
        break;
      }
      outcome = await play(agent, { resume: { interrupt: outcome.interrupt, value: value.value } }, {
        scope, signal: callSignal,
        // Any other model is found again by its reference.
        ...(typeof model === "object" && "stream" in model ? { model, modelOptions } : {}),
      });
    }
  } catch (caught) {
    signal.throwIfAborted();
    if (!trial.waitingFor.length) error = caught;
  }
  signal.throwIfAborted();
  const result: CaseResult = {
    caseId: evalCase.id, status: EVAL_RESULT_STATUS.PASSED, case: { input, context, toolResults, approvals, expected, metadata }, text: outcome?.text ?? "", output: outcome?.output ?? null,
    messages: [...(outcome?.messages ?? [])], tools: trial.calls(outcome?.tools ?? []), checks: [], scores: [], waitingFor: trial.waitingFor,
    usage: outcome?.usage ?? aggregateUsage([]), judgeUsage: aggregateUsage([]), durationMs: Math.round(performance.now() - startedAt), error: null,
  };
  if (trial.waitingFor.length) return { result: { ...result, status: EVAL_RESULT_STATUS.WAITING }, replay: trial.record };
  const broken = error === undefined ? outcome?.status === "failed" ? outcome.error : null : errorInfo(error);
  if (broken) return { result: { ...result, status: EVAL_RESULT_STATUS.ERROR, error: broken }, replay: null };

  const checks = checkExpected(expected, result);
  const scored = await score(scorers, { input, context, expected, metadata, output: result.output, text: result.text, messages: result.messages!, tools: result.tools, usage: result.usage, durationMs: result.durationMs }, signal);
  signal.throwIfAborted();
  const status = scored.error ? EVAL_RESULT_STATUS.ERROR : verdict(checks, scored.scores, outcome!.status === "completed");
  return { result: { ...result, ...scored, checks, status }, replay: null };
}

/** With nothing to check, reaching its end is all that can be asked of the agent. */
function verdict(checks: readonly EvalCheck[], scores: readonly EvalScore[], completed: boolean): "passed" | "failed" {
  const verdicts = [...checks, ...scores].flatMap(({ passed }) => passed ?? []);
  return (verdicts.length ? verdicts.every(Boolean) : completed) ? EVAL_RESULT_STATUS.PASSED : EVAL_RESULT_STATUS.FAILED;
}

async function score(scorers: readonly Scorer[], input: Parameters<Scorer["run"]>[0], signal: AbortSignal) {
  const settled = await Promise.allSettled(scorers.map(async (scorer) => scorer.run(input, signal)));
  const scores: EvalScore[] = [];
  let judgeUsage: UsageSummary = aggregateUsage([]), error: CaseResult["error"] = null;
  for (const [index, one] of settled.entries()) {
    if (one.status === "fulfilled") {
      if (one.value.score) scores.push(one.value.score);
      judgeUsage = addUsage(judgeUsage, one.value.usage);
    } else {
      const info = errorInfo(one.reason);
      error ??= { ...info, message: `Scorer ${scorers[index]!.id}: ${info.message}` };
    }
  }
  return { scores, judgeUsage, error };
}

/** One call of the Agent up to its end or its next question; a failed run is an outcome too. */
async function play(agent: Agent<any, any, any>, input: unknown, options: object): Promise<StreamOutcome> {
  let outcome: StreamOutcome | undefined;
  for await (const event of agent.stream(input as never, options as never) as AsyncIterable<{ type: string; payload: unknown }>)
    if (event.type === "stream.end" || event.type === "stream.suspended") outcome = event.payload as StreamOutcome;
  return outcome!;
}

interface Question {
  interrupt: InterruptRecord;
  /** The tool call it is about; for an approval inside Code Mode the inner call. */
  call: { tool: string; arguments: JsonObject } | null;
  /** The answer it got did not fit, so it asks again. */
  refused: boolean;
}
function questionOf(agent: Agent<any, any, any>, { interrupt, tools }: StreamOutcome): Question {
  const id = interrupt!.actionRef?.toolExecutionId, tool = tools.find((one) => one.id === id);
  if (!tool) return { interrupt: interrupt!, call: null, refused: false };
  const definition = trialAgent(agent).tools().find(({ name }) => name === tool.toolName), payload = interrupt!.payload as Record<string, JsonValue> | null;
  if (definition && TRIAL in definition && interrupt!.kind === "tool-result" && typeof payload?.tool === "string")
    return { interrupt: interrupt!, call: { tool: payload.tool, arguments: payload.input as JsonObject }, refused: payload.invalidResponse !== undefined };
  return { interrupt: interrupt!, call: { tool: tool.toolName, arguments: tool.arguments }, refused: false };
}

export interface TrialAgent {
  tools(): readonly Tool[];
  model(selection?: ModelSelection): ModelRef;
  /** Null when no such run is stored in the scope, undefined when the Agent stores none. */
  readRun(streamId: string, scope?: Scope): Promise<StoredRun | null | undefined>;
}
/** Core's `TrialRun`. */
export interface StoredRun {
  agentId: string;
  status: string;
  context: JsonObject | null;
  input: MessageData[];
  tools: readonly StoredTool[];
  interrupts: readonly InterruptRecord[];
  pluginStates: readonly { readonly namespace: string; readonly data: JsonValue }[];
}
interface StoredTool {
  id: string;
  toolName: string;
  arguments: JsonObject;
  status: string;
  output: JsonValue | null;
  result: MessageData | null;
  error: ErrorInfo | null;
}
/** What core puts on an Agent for experiments. */
export const trialAgent = (agent: Agent<any, any, any>): TrialAgent => (agent as unknown as { [TRIAL]: TrialAgent })[TRIAL];

/** Answers one run of a case; core's `AgentTrial`. */
class CaseTrial {
  /** Ends the run once it waits. */
  readonly stop = new AbortController();
  readonly waitingFor: EvalWaitingFor[] = [];
  readonly record: EvalReplay = { models: [], tools: [] };
  readonly #saved: SavedResults;
  readonly #real: ReadonlySet<string>;
  #models: EvalReplay["models"];
  readonly #tools: EvalReplay["tools"];
  /** Calls inside Code Mode, by the execution of their script. */
  readonly #inner: { parent: string; call: EvalToolCall }[] = [];
  /** Scripts that miss a result: they get nothing more. */
  readonly #ended = new Set<string>();
  /** The approvals each question was given since the last model call. */
  readonly #given = new Set<string>();

  constructor(saved: ConstructorParameters<typeof SavedResults>[0], real: ReadonlySet<string>, replay: EvalReplay | null) {
    this.#saved = new SavedResults(saved);
    this.#real = real;
    this.#models = [...(replay?.models ?? [])];
    this.#tools = [...(replay?.tools ?? [])];
  }

  async tool({ tool, arguments: args, parent }: { tool: string; arguments: JsonObject; parent: string | null }, run: () => Promise<unknown>): Promise<unknown> {
    if (parent !== null && this.#ended.has(parent)) throw new Error(NO_SAVED_RESULT);
    const real = this.#real.has(tool);
    const inner = (status: EvalToolCall["status"], output: JsonValue | null, error: string | null) => {
      if (parent !== null) this.#inner.push({ parent, call: { toolName: tool, arguments: args, status, output, error, real } });
    };
    try {
      const value = await (real ? this.#runReal(tool, args, run) : this.#savedValue(tool, args, parent));
      if (!(value instanceof ToolSuspension)) inner("succeeded", real ? valueOf(value) : value as JsonValue, null);
      return value;
    } catch (error) {
      if (parent === null || !this.#ended.has(parent)) inner("failed", null, errorInfo(error).message);
      throw error;
    }
  }

  async *model(request: ModelRequest, run: () => AsyncIterable<ModelChunk>): AsyncIterable<ModelChunk> {
    if (this.waitingFor.length) {
      this.stop.abort(new Error(NO_SAVED_RESULT));
      this.stop.signal.throwIfAborted();
    }
    this.#given.clear();
    const digest = digestOf(request), next = this.#models.shift();
    if (next?.request === digest) {
      this.record.models.push(next);
      yield { type: "response", response: next.response };
      return;
    }
    this.#models = [];
    let response: ModelResponse | undefined, usage: ModelResponse["usage"];
    for await (const chunk of run()) {
      if (chunk.type === "usage") usage = chunk.usage;
      if (chunk.type === "response") response = chunk.response;
      yield chunk;
    }
    if (response) this.record.models.push({ request: digest, response: { ...response, ...(response.usage ?? usage ? { usage: response.usage ?? usage } : {}) } });
  }

  /** The saved value for a question. One approval answers a call once, so a tool that keeps asking is not answered for ever. */
  answer(approvals: readonly SavedApproval[], { interrupt, call, refused }: Question): SavedApproval | undefined {
    if (refused) return undefined;
    const execution = interrupt.kind === "tool-result" && call?.tool !== interrupt.actionRef?.toolName ? interrupt.id : String(interrupt.actionRef?.toolExecutionId);
    const left = approvals.filter((_, index) => !this.#given.has(`${index}:${execution}`));
    const found = findApproval(left, interrupt, call);
    if (found) this.#given.add(`${approvals.indexOf(found)}:${execution}`);
    return found;
  }

  waitForApproval({ interrupt: { definitionId, payload, responseJsonSchema }, call }: Question): void {
    this.waitingFor.push({ kind: "approval", interruption: definitionId, tool: call?.tool ?? null, arguments: call?.arguments ?? null, payload, responseJsonSchema });
  }

  /** The run's calls that got an answer, those of a script after it. */
  calls(tools: readonly StateTool[]): EvalToolCall[] {
    return tools.flatMap(({ id, toolName, arguments: args, status, output, result, error }) => {
      const inner = this.#inner.filter(({ parent }) => parent === id).map(({ call }) => call);
      const open = !["succeeded", "failed", "denied"].includes(status) || (status === "failed" && error?.message === NO_SAVED_RESULT) || this.#ended.has(id);
      if (open) return inner;
      const real = this.#real.has(toolName) && status !== "denied";
      return [{ toolName, arguments: args, status: status as EvalToolCall["status"], output: status === "succeeded" ? output ?? messageValue(result) : null, error: error?.message ?? null, real }, ...inner];
    });
  }

  #savedValue(tool: string, args: JsonObject, parent: string | null): JsonValue {
    const saved = this.#saved.take(tool, args);
    if (saved?.error !== undefined) throw new Error(saved.error);
    if (saved) return saved.output!;
    const asked = canonicalJson([tool, args]);
    if (!this.waitingFor.some((one) => one.kind === "tool" && canonicalJson([one.tool, one.arguments]) === asked)) this.waitingFor.push({ kind: "tool", tool, arguments: args });
    if (parent !== null) this.#ended.add(parent);
    throw new Error(NO_SAVED_RESULT);
  }

  async #runReal(tool: string, args: JsonObject, run: () => Promise<unknown>): Promise<unknown> {
    const key = canonicalJson([tool, args]), known = this.#tools.findIndex((one) => canonicalJson([one.tool, one.arguments]) === key);
    const keep = (result: EvalReplay["tools"][number]["result"]) => { this.record.tools.push({ tool, arguments: args, result }); };
    if (known >= 0) {
      const [{ result }] = this.#tools.splice(known, 1) as [EvalReplay["tools"][number]];
      keep(result);
      if ("error" in result) throw new Error(result.error);
      if ("suspended" in result) return new ToolSuspension(result.suspended);
      return "content" in result ? new ToolMessage(result.content) : result.output;
    }
    try {
      const done = await run();
      if (done instanceof ToolSuspension) keep({ suspended: done.payload });
      else {
        const { message, output } = done as { message: ToolMessage; output: JsonValue | null }, [first] = message.content;
        // A tool that returned a message of its own has no output, and so has one that returned null.
        keep(output !== null || (first?.type === "data" && first.data === null) ? { output } : { content: [...message.content] });
      }
      return done;
    } catch (error) {
      keep({ error: errorInfo(error).message });
      throw error;
    }
  }
}

/** The value of what `run` gave, or of its replay. */
function valueOf(done: unknown): JsonValue | null {
  if (done instanceof ToolMessage) return messageValue(done);
  if (typeof done === "object" && done !== null && "message" in done && done.message instanceof ToolMessage)
    return (done as unknown as { output: JsonValue | null }).output ?? messageValue(done.message);
  return done as JsonValue;
}

/** What a tool's message says: its data or its text; null for other content. */
export function messageValue(message: { readonly content: readonly ContentPart[] } | null): JsonValue | null {
  const content = message?.content ?? [], [first] = content;
  if (content.length === 1 && first!.type === "data") return first!.data;
  return content.length && content.every((part) => part.type === "text") ? content.map((part) => (part as { text: string }).text).join("\n") : null;
}

/** Message ids are generated, so an equal conversation has other ones. */
function digestOf({ messages, ...request }: ModelRequest): string {
  const json = canonicalJson(JSON.parse(JSON.stringify({ ...request, messages: messages.map(({ id: _id, ...message }) => message) })) as JsonObject);
  return createHash("sha256").update(json).digest("hex");
}
