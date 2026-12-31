import type {
  StartInput, ModelRef, JsonObject, JsonValue, Scope, RuntimeState, StateTool, EventContext, EventKind,
  StreamOutcome, SessionModelInfo, SessionRecord, ThreadInfo, StreamLimits,
  Instruction, Checkpoint, CheckpointInfo, HistoryDataPage, StreamRecord, TurnRecord,
  ModelAttemptRecord, ToolExecutionRecord, InterruptRecord, StoredRecord,
  ExecutionReceipt as WireExecutionReceipt, SendSignalOptions, UsageSummary,
  MessageData, GraphInterrupt, GraphOutcome, GraphOutcomeStatus, GraphRun, GraphRunStatus, GraphStepRecord, GraphAgentRecord, AgentRunUpdate,
  EvalDataset, EvalCase, EvalExperiment, EvalResult, EvalResultStatus, EvalExperimentStatus, EvalComparison, EvalRunScore, EvalScoreDay, CreateFeedback,
  EvalAnswer as WireEvalAnswer, CreateEvalDataset as WireCreateEvalDataset, EvalDatasetChanges as WireEvalDatasetChanges,
  CreateEvalCase as WireCreateEvalCase, EvalCaseChanges as WireEvalCaseChanges,
} from "./wire.js";
import type { z } from "zod";
import type { RequestOptions } from "./transport.js";
import type { AgentTypes, GraphTypes, UntypedAgent, UntypedGraph } from "./register.js";

/** JSON values returned by HTTP, never hydrated core instances. */
export type Serialized<T> = T extends Date ? string
  : T extends (...args: never[]) => unknown ? never
  : T extends readonly (infer U)[] ? readonly Serialized<U>[]
  : T extends object ? { [K in keyof T as T[K] extends (...args: never[]) => unknown ? never : K]: Serialized<T[K]> }
  : T;
export type Input = StartInput;
/** An answer `{ interrupt, value }` with `Where` added to its interrupt; the value as sent, correlated with the interrupt. */
type AnswerTo<Answer, Where = {}> = Answer extends { interrupt: infer I extends { id: string }; value: infer V } ? { interrupt: I & Where; value: Serialized<V> } : never;
/**
 * Pass an outcome's or state's `interrupt` as is; only its `id` and `threadId` are sent. Its `streamId` lets an aborted
 * `signal` abort a `generate` resume on the server, which runs on that stream.
 */
export type ResumeTarget<A extends AgentTypes = UntypedAgent> = AnswerTo<A["answer"], { threadId: string; streamId?: string }>;
export interface RecoverTarget { threadId: string; streamId: string }
/** What `AgentClient.generate` and `stream` take, as in core: new input, a resume or a recovery. */
export type AgentInput<A extends AgentTypes = UntypedAgent> =
  | Input | { resume: ResumeTarget<A>; recover?: never } | { recover: RecoverTarget; resume?: never };
/** What callers pass as `context`: the registered Agent's or graph's context input, any JSON object otherwise. */
type ContextInput<T extends { context: unknown }> = Serialized<T["context"]>;
/** `context` is required when the context input has a required key, as in core; `never` (no contextSchema on a graph) takes none. */
type WithContext<O, Context> = [Context] extends [never] ? O : {} extends Context ? O : O & { context: Context };
/** The options argument: required when the options have a required key. */
export type CallArguments<O> = [O] extends [never] ? [options?: O] : {} extends O ? [options?: O] : [options: O];
export interface ExecutionOptions<Context = JsonObject, S extends z.ZodType | undefined = z.ZodType> extends RequestOptions {
  model?: string | ModelRef;
  modelOptions?: JsonObject;
  scope?: Scope;
  context?: Context;
  limits?: Partial<StreamLimits>;
  /** Tools this execution does not offer to the model and refuses, as in core. */
  disabledTools?: readonly string[];
  /**
   * The final answer's schema, as in core: sent as JSON Schema within the server's limits, and a completed execution's
   * `output` is parsed with it. A continuation passes the schema its execution started with.
   */
  outputSchema?: S;
  /** New executions only. */
  id?: string;
}
/** A new execution's options, with `context` required when the Agent's requires a key; a continuation's take no `id`. */
export type ExecutionOptionsFor<I, A extends AgentTypes = UntypedAgent, S extends z.ZodType | undefined = z.ZodType> = I extends Input
  ? WithContext<ExecutionOptions<ContextInput<A>, S>, ContextInput<A>>
  : Omit<ExecutionOptions<ContextInput<A>, S>, "id">;
/** The `output` of a call given `outputSchema: S`: its Zod output; any JSON without one, or when that output is not known. */
export type CallOutput<S> = [S] extends [z.ZodType] ? (unknown extends z.output<S> ? JsonValue : Exclude<z.output<S>, undefined>) : JsonValue;
/** Options of a Session resume or recover: a Session owns its stream ids and scope, and the stored context is kept unless given. */
export type SessionContinuationOptions<A extends AgentTypes = UntypedAgent> = Omit<ExecutionOptions<ContextInput<A>>, "id" | "scope">;
/** Options of a follow-up, with `context` required when the Agent's requires a key. */
export type SessionCallOptions<A extends AgentTypes = UntypedAgent> = WithContext<SessionContinuationOptions<A>, ContextInput<A>>;
export interface SessionOptions extends RequestOptions {
  id?: string;
  scope?: Scope;
  /** A model id or a ModelRef, as in core `createSession()`. */
  model?: string | ModelRef;
  metadata?: JsonObject;
  threadId?: string;
}
export interface CreateThreadOptions extends RequestOptions {
  id?: string;
  title?: string;
  messages?: readonly MessageData[];
  metadata?: JsonObject;
}
export interface ThreadTarget extends RequestOptions { threadId: string }
export interface ForkOptions extends ThreadTarget {
  id?: string;
  atCheckpointId?: string;
  atMessageId?: string;
  metadata?: JsonObject;
}
export interface PageOptions extends RequestOptions { limit?: number; cursor?: string }
/** `scope` filters the read like a list's: an item outside it answers 404. */
export interface ScopedRequestOptions extends RequestOptions { scope?: Scope }
export interface ScopedPageOptions extends PageOptions { scope?: Scope }
export interface ExecutionListOptions<S extends string = string> extends ScopedPageOptions { status?: S }
export interface HistoryOptions extends ScopedPageOptions { atCheckpointId?: string }
export interface AbortOptions extends RequestOptions { reason?: string }
/** Pass the state's `interrupt` as is; only its `id` is sent. */
export type ResumeInput<A extends AgentTypes = UntypedAgent> = AnswerTo<A["answer"]>;
export interface RecoverInput { streamId: string }
/** `scope` filters the target like `abort`. */
export type SignalInput = SendSignalOptions & { scope?: Scope };
/** A Session signals its selected Thread. */
export type SessionSignalInput = Omit<SendSignalOptions, "threadId" | "streamId">;
export interface AppendRecordInput { namespace: string; id?: string; scope?: Scope; data: JsonValue }
export interface RecordsOptions extends ScopedPageOptions { namespace: string }
export interface Page<T> { items: readonly T[]; nextCursor: string | null }
export interface AgentInfo {
  id: string;
  model: ModelRef;
  instructions: Serialized<Instruction>;
  limits: StreamLimits;
  /** The JSON Schema of the `context` the Agent takes; `null` when it declares no contextSchema. */
  contextJsonSchema: JsonObject | null;
  /** `sessions` is present only when the Agent supports sessions. */
  links: { sessions?: string };
}
export interface SessionInfo {
  id: string; agentId: string; scope: Scope; metadata: JsonObject;
  selectedThreadId: string | null; model: ModelInfo; idle: boolean; disposed: boolean;
}
export interface ThreadDescriptor { id: string; scope: Scope }
/** A tool's schemas as JSON Schema; the optional ones are present only when the tool declares them. */
export interface ToolInfo {
  name: string;
  description: string;
  inputJsonSchema: JsonObject;
  outputJsonSchema?: JsonObject;
  progressJsonSchema?: JsonObject;
  contextJsonSchema?: JsonObject;
  payloadJsonSchema?: JsonObject;
  /** `{}` when the tool takes no response. */
  responseJsonSchema: JsonObject;
}
/** A plugin of the Agent's Controller. */
export interface PluginInfo {
  id: string;
  version: number;
  /** `false` once it was detached over HTTP. */
  attached: boolean;
  tools: ToolInfo[];
  /** A `"notification"` hook only watches; the others can change or stop a run. */
  hooks: { event: string; kind: EventKind }[];
  /** All it registered, its tools included. */
  capabilities: { kind: string; id: string }[];
}
export type ModelInfo = Serialized<SessionModelInfo> & { options?: JsonObject };
/** Each registered tool's state, narrowed by `toolName`. */
type ToolStateOf<T> = { [K in keyof T & string]: T[K] extends { output: infer O; progress: infer P } ? StateTool<K, P, O> : never }[keyof T & string];
/** `T` with its `output` as the client parsed it, not Serialized: a typed stream stays assignable to an untyped one. */
type WithOutput<T, Output> = { [K in keyof T]: K extends "output" ? Output | null : T[K] };
/** `output` is partial JSON while an answer streams, then a completed call's `Output` (see CallOutput). */
export type State<A extends AgentTypes = UntypedAgent, Output = JsonValue> =
  WithOutput<Serialized<RuntimeState<JsonValue, ToolStateOf<A["tools"]>, A["interrupt"]>>, JsonValue | Output>;
export type StateEvent<A extends AgentTypes = UntypedAgent, Output = JsonValue> = Serialized<EventContext> & { type: "state.changed"; timestamp: string; payload: { state: State<A, Output> } };
/** `output` is the call's `Output` (see CallOutput). */
export type GenerateResult<A extends AgentTypes = UntypedAgent, Output = JsonValue> = WithOutput<Serialized<StreamOutcome<JsonValue, A["interrupt"], ToolStateOf<A["tools"]>>>, Output>;
export type SessionData = Serialized<SessionRecord>;
export type ThreadData = Serialized<ThreadInfo>;
export type CheckpointData = Serialized<Checkpoint>;
export type SnapshotData = CheckpointData & {
  activeStreamId: string | null;
  currentCheckpointId: string;
  usage: Serialized<UsageSummary>;
};
export type CheckpointSummary = Serialized<CheckpointInfo>;
export type HistoryPage = Serialized<HistoryDataPage>;
export type StreamData = Serialized<StreamRecord>;
/** `owned`: a live server holds the Thread. A `running` execution that is not owned was cut off and can be recovered. */
export type ListedStreamData = StreamData & { owned: boolean };
export type TurnData = Serialized<TurnRecord>;
export type ModelAttemptData = Serialized<ModelAttemptRecord>;
export type ToolExecutionData = Serialized<ToolExecutionRecord>;
export type InterruptData = Serialized<InterruptRecord>;
export type RecordData = Serialized<StoredRecord>;
export type ExecutionReceipt = Serialized<WireExecutionReceipt>;

export type GraphRunData = Serialized<GraphRun>;
export type GraphStepData = Serialized<GraphStepRecord>;
/** An Agent run of a node, from `runs.get(runId).agents()`. */
export type GraphAgentData = Serialized<GraphAgentRecord>;
export type GraphInterruptData = Serialized<GraphInterrupt>;
export type GraphOutcomeData<G extends GraphTypes = UntypedGraph> = Serialized<GraphOutcome<G["state"], G["interrupt"]>>;
export type { GraphRunStatus, GraphOutcomeStatus };
export interface GraphInfo {
  id: string;
  nodes: readonly string[];
  mermaid: string;
  inputJsonSchema: JsonObject;
  contextJsonSchema: JsonObject | null;
  interruptions: readonly { id: string; version: number; payloadJsonSchema: JsonObject | null; responseJsonSchema: JsonObject }[];
  links: { runs: string };
}
export interface GraphRunOptions extends RequestOptions { scope?: Scope }
export interface GraphAbortOptions extends GraphRunOptions { reason?: string }
/** Pass a run's `interrupts[i]` as `interrupt` as is; only its `id` is sent. */
export type GraphAnswerInput<G extends GraphTypes = UntypedGraph> = AnswerTo<G["answer"]>;
/**
 * What `GraphClient.run` and `stream` take, as `Graph.run`: the run's input, a resume of a suspended run, or a recover of
 * a crashed one whose lease expired.
 */
export type GraphInput<G extends GraphTypes = UntypedGraph> =
  | Serialized<G["input"]> | { resume: { runId: string; answers: readonly GraphAnswerInput<G>[] } } | { recover: { runId: string } };
type GraphContinuation = { resume: unknown } | { recover: unknown };
/**
 * `GraphCallOptions` of `@beavory/graph` over HTTP. `runId` names a new run: retrying with the
 * same id answers 409 `GraphRunConflict` instead of starting it twice. A resume or recover names its run in its target.
 */
export interface GraphCallOptions<Context = JsonObject> extends RequestOptions { runId?: string; maxSteps?: number; scope?: Scope; context?: Context }
/** The input parameter for `In`: a resume or recover as given, or run input checked against the graph's input, unknown keys included. */
export type GraphInputFor<In, G extends GraphTypes = UntypedGraph> = In extends GraphContinuation ? In : Serialized<G["input"]>;
/**
 * A new run's options, with `context` required when the graph's requires a key; a resume or recover keeps the stored
 * context unless given and takes no `runId`, which the server refuses (400): it names its run in its target.
 */
export type GraphCallOptionsFor<In, G extends GraphTypes = UntypedGraph> = In extends GraphContinuation
  ? Omit<GraphCallOptions<ContextInput<G>>, "runId"> & { runId?: never }
  : WithContext<GraphCallOptions<ContextInput<G>>, ContextInput<G>>;
export interface GraphRunsOptions extends ScopedPageOptions { status?: GraphRunStatus }
/** Graph stream events in the order the server sends them: `graph.started` first, with the run's id, and `graph.suspended` or `graph.end` last. */
export type GraphStreamEvent<G extends GraphTypes = UntypedGraph> =
  | { type: "graph.started"; graphId: string; runId: string; startedAt: string }
  | { type: "step.start"; step: number; nodes: readonly string[] }
  | { type: "node.progress"; step: number; node: string; progress: JsonValue }
  /** What a step of an Agent changed that the node called with `ctx.signal`: new or changed records, each whole, and new messages. */
  | { type: "node.agent"; step: number; node: string; agent: Serialized<AgentRunUpdate> }
  | { type: "node.end"; step: number; node: string; update: JsonObject }
  | { type: "step.end"; step: number; state: Serialized<G["state"]> }
  | { type: "graph.suspended"; outcome: GraphOutcomeData<G> }
  /** Completed, failed or cancelled. */
  | { type: "graph.end"; outcome: GraphOutcomeData<G> };

export type EvalDatasetData = Serialized<EvalDataset>;
export type EvalCaseData = Serialized<EvalCase>;
export type EvalExperimentData = Serialized<EvalExperiment>;
export type EvalResultData = Serialized<EvalResult>;
export type EvalComparisonData = Serialized<EvalComparison>;
export type EvalRunScoreData = Serialized<EvalRunScore>;
export type EvalScoreDayData = Serialized<EvalScoreDay>;
export type { CreateFeedback, EvalExperimentStatus, EvalResultStatus };
/** Inputs as in `@beavory/evals`; their lists are readonly, so what the client read can be sent back. */
export type CreateEvalDataset = Serialized<WireCreateEvalDataset>;
export type EvalDatasetChanges = Serialized<WireEvalDatasetChanges>;
export type CreateEvalCase = Serialized<WireCreateEvalCase>;
export type EvalCaseChanges = Serialized<WireEvalCaseChanges>;
export type EvalAnswer = Serialized<WireEvalAnswer>;
export interface EvalDatasetsOptions extends ScopedPageOptions { agentId?: string }
/** The cases or experiments of a dataset. */
export interface EvalDatasetPageOptions extends ScopedPageOptions { datasetId: string }
export interface EvalResultsOptions extends ScopedPageOptions { status?: EvalResultStatus }
/** `scorer: null` for users' feedback. */
export interface EvalRunScoresOptions extends ScopedPageOptions { agentId: string; scorer?: string | null; passed?: boolean; streamId?: string }
/** `since` is 30 days ago by default. */
export interface EvalScoreDaysOptions extends ScopedRequestOptions { agentId: string; since?: string }
/** `signal` only closes the request; `cancel` stops an experiment. */
export interface ContinueExperimentOptions extends ScopedRequestOptions {
  model?: string | ModelRef;
  /** How many cases run at a time; 4 by default, at most 100. */
  concurrency?: number;
}
export interface StartExperimentOptions extends ContinueExperimentOptions {
  datasetId: string;
  modelOptions?: JsonObject;
  /** Instead of the agent's own. */
  instructions?: string | Instruction;
  /** How often each case runs; 1 by default, at most 1000. */
  repeat?: number;
}
