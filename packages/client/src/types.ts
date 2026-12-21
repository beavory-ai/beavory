import type {
  StartInput, ModelRef, JsonObject, JsonValue, Scope, RuntimeState, EventContext,
  StreamOutcome, SessionModelInfo, SessionRecord, ThreadInfo, StreamLimits,
  Instruction, Checkpoint, CheckpointInfo, HistoryDataPage, StreamRecord, TurnRecord,
  ModelAttemptRecord, ToolExecutionRecord, InterruptRecord, StoredRecord,
  ExecutionReceipt as WireExecutionReceipt, SendSignalOptions, UsageSummary,
  MessageData, ErrorInfo, GraphInterrupt, GraphRun, GraphRunStatus, GraphStepRecord,
} from "./wire.js";
import type { RequestOptions } from "./transport.js";

/** JSON values returned by HTTP, never hydrated core instances. */
export type Serialized<T> = T extends Date ? string
  : T extends (...args: never[]) => unknown ? never
  : T extends readonly (infer U)[] ? readonly Serialized<U>[]
  : T extends object ? { [K in keyof T as T[K] extends (...args: never[]) => unknown ? never : K]: Serialized<T[K]> }
  : T;
export type Input = StartInput;
/** Pass an outcome's or state's `interrupt` as is; only its `id` and `threadId` are sent. */
export interface ResumeTarget { interrupt: { id: string; threadId: string }; value: JsonValue }
export interface RecoverTarget { threadId: string; streamId: string }
/** What `AgentClient.generate` and `stream` take, as in core: new input, a resume or a recovery. */
export type AgentInput = Input | { resume: ResumeTarget; recover?: never } | { recover: RecoverTarget; resume?: never };
export interface ExecutionOptions extends RequestOptions {
  model?: string | ModelRef;
  modelOptions?: JsonObject;
  scope?: Scope;
  context?: JsonObject;
  limits?: Partial<StreamLimits>;
  /** New executions only. */
  id?: string;
}
export type ExecutionOptionsFor<I extends AgentInput> = I extends Input ? ExecutionOptions : Omit<ExecutionOptions, "id">;
/** A Session owns its stream ids and scope. */
export type SessionCallOptions = Omit<ExecutionOptions, "id" | "scope">;
export interface SessionOptions extends RequestOptions {
  id?: string;
  scope?: Scope;
  model?: ModelRef;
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
export interface ScopedPageOptions extends PageOptions { scope?: Scope }
export interface ExecutionListOptions<S extends string = string> extends PageOptions { status?: S }
export interface HistoryOptions extends PageOptions { atCheckpointId?: string }
export interface AbortOptions extends RequestOptions { reason?: string }
export interface ResumeInput { interrupt: { id: string }; value: JsonValue }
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
  /** `sessions` is present only when the Agent supports sessions. */
  links: { sessions?: string };
}
export interface SessionInfo {
  id: string; agentId: string; scope: Scope; metadata: JsonObject;
  selectedThreadId: string | null; model: ModelInfo; idle: boolean; disposed: boolean;
}
export interface ThreadDescriptor { id: string; scope: Scope }
export interface ToolInfo { name: string; description: string; inputJsonSchema: JsonObject; outputJsonSchema?: JsonObject }
export type ModelInfo = Serialized<SessionModelInfo> & { options?: JsonObject };
export type State = Serialized<RuntimeState>;
export type StateEvent = Serialized<EventContext> & { type: "state.changed"; timestamp: string; payload: { state: State } };
export type GenerateResult = Serialized<StreamOutcome>;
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
export type TurnData = Serialized<TurnRecord>;
export type ModelAttemptData = Serialized<ModelAttemptRecord>;
export type ToolExecutionData = Serialized<ToolExecutionRecord>;
export type InterruptData = Serialized<InterruptRecord>;
export type RecordData = Serialized<StoredRecord>;
export type ExecutionReceipt = Serialized<WireExecutionReceipt>;

export type GraphRunData = Serialized<GraphRun>;
export type GraphStepData = Serialized<GraphStepRecord>;
export type GraphInterruptData = Serialized<GraphInterrupt>;
export type { GraphRunStatus };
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
/** `runId` names the new run: retrying with the same id answers 409 `GraphRunConflict` instead of starting it twice. */
export interface GraphStartOptions extends GraphRunOptions { runId?: string; maxSteps?: number }
export interface GraphResumeOptions extends GraphRunOptions { maxSteps?: number }
export interface GraphRunsOptions extends ScopedPageOptions { status?: GraphRunStatus }
export interface GraphStepEntry { index: number; nodes: readonly string[]; updates: Readonly<Record<string, JsonObject>>; state: JsonObject }
/** Graph stream events in the order the server sends them; `graph.started` is first and carries the run's id. */
export type GraphStreamEvent =
  | { type: "graph.started"; graphId: string; runId: string; startedAt: string }
  | { type: "step.start"; step: number; nodes: readonly string[] }
  | { type: "node.progress"; step: number; node: string; progress: JsonValue }
  | { type: "node.end"; step: number; node: string; update: JsonObject }
  | { type: "step.end"; step: number; state: JsonObject }
  | { type: "graph.suspended"; result: { status: "suspended"; state: JsonObject; steps: readonly GraphStepEntry[]; interrupts: readonly GraphInterruptData[] } }
  | { type: "graph.completed"; result: { status: "completed"; state: JsonObject; steps: readonly GraphStepEntry[] } }
  | { type: "graph.failed"; error: ErrorInfo };
