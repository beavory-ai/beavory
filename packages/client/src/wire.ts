// Client-owned JSON wire shapes. Compatibility is checked against core in tests only.

export type StartInput = string | MessageData | readonly MessageData[];

export interface MessageData {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly role: MessageRole;
  readonly content: readonly ContentPart[];
  readonly metadata?: JsonObject;
  readonly providerState?: JsonValue;
  readonly toolCallId?: string;
}

export type MessageRole = "system" | "user" | "assistant" | "tool";

export type ContentPart = ({
  readonly type: "text";
  readonly text: string;
} | {
  readonly type: "reasoning";
  readonly text: string;
  readonly providerState?: JsonValue;
} | {
  readonly type: "tool-call";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly arguments: JsonObject;
} | {
  readonly type: "image" | "audio" | "file";
  readonly mediaType: string;
  readonly data: string;
} | {
  readonly type: "data";
  readonly data: JsonValue;
}) & {
  readonly metadata?: JsonObject;
};

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | {
  readonly [key: string]: JsonValue;
};

export type JsonObject = {
  readonly [key: string]: JsonValue;
};

export interface ModelRef {
  providerId: string;
  modelId: string;
  /** Non-secret identity of a concrete connection, when supplied by an adapter. */
  connectionId?: string;
}

export type Scope = Readonly<Record<string, string | number | boolean>>;

/** `Output`, `Tool` and `Interrupt` take a registered Agent's types, as in core. */
export interface RuntimeState<Output = JsonValue, Tool = StateTool, Interrupt = InterruptRecord> {
  readonly status: StreamStatus | "idle" | "closed";
  readonly threadId: string | null;
  readonly streamId: string | null;
  /** Committed messages and the current draft, in conversation order. */
  readonly messages: readonly RuntimeMessage[];
  readonly currentMessage: RuntimeDraft | null;
  readonly tools: readonly Tool[];
  readonly interrupt: Interrupt | null;
  /** The structured output, set when the execution completes with an outputSchema. */
  readonly output: Output | null;
  /** Cumulative for the current execution, updated after each model call. */
  readonly usage: UsageSummary;
  /** Set when the execution ends or suspends. */
  readonly reason: string | null;
  readonly queuedInputs: number;
  readonly error: ErrorInfo | null;
}

export type StreamStatus = "pending" | "running" | "suspended" | "interrupted" | "completed" | "stopped" | "failed" | "cancelled";
export type StreamOutcomeStatus = "completed" | "stopped" | "failed" | "cancelled" | "suspended" | "interrupted";
export type TurnStatus = "running" | "completed" | "stopped" | "failed" | "cancelled";
export type ModelAttemptStatus = "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
export type ToolExecutionStatus = "pending" | "suspended" | "resuming" | "running" | "succeeded" | "failed" | "denied" | "cancelled" | "interrupted";
export type InterruptStatus = "pending" | "resolved" | "cancelled";

export type RuntimeMessage = Omit<MessageData, "content"> & {
  readonly content: readonly (ContentPart | RuntimePart)[];
};

export type RuntimePart = {
  readonly partId: string;
  readonly partIndex: number;
  readonly status: "streaming" | "completed" | "interrupted";
} & ({
  [K in "text" | "reasoning"]: {
    readonly type: K;
    readonly text: string;
  };
}["text" | "reasoning"] | {
  readonly type: "tool-call";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly arguments?: JsonObject;
});

export type RuntimeDraft = Omit<MessageData, "content"> & {
  readonly content: readonly RuntimePart[];
};

export interface StateTool<Name = string, Progress = JsonValue, Output = JsonValue> {
  readonly id: string;
  readonly toolCallId: string;
  readonly toolName: Name;
  readonly arguments: JsonObject;
  readonly status: ToolExecutionStatus;
  readonly progress: Progress | null;
  readonly result: MessageData | null;
  readonly output: Output | null;
  readonly error: ErrorInfo | null;
}

export interface ErrorInfo extends ErrorOrigin {
  name: string;
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface ErrorOrigin {
  source: "beavory" | "provider" | "plugin" | "tool" | "storage" | "application";
  providerId?: string;
  modelId?: string;
  pluginId?: string;
  eventId?: string;
  toolName?: string;
  backendId?: string;
}

export interface InterruptRecord {
  kind: "decision" | "tool-result";
  id: string;
  threadId: string;
  streamId: string;
  checkpointId: string;
  definitionId: string;
  definitionVersion: number;
  pluginId: string;
  payload: JsonValue;
  responseJsonSchema: JsonObject;
  actionRef: JsonObject | null;
  status: InterruptStatus;
  response: JsonValue | null;
  resolvedDecision: JsonValue | null;
  createdAt: string;
  resolvedAt: string | null;
  revision: number;
}

export interface EventContext {
  controllerId?: string;
  agentId?: string;
  sessionId?: string;
  scope?: JsonObject;
  threadId?: string;
  streamId?: string | null;
  handleId?: string;
  sequence?: number;
  timestamp?: string;
  checkpointRevision?: number;
}

export interface StreamOutcome<Output = JsonValue, Interrupt = InterruptRecord, Tool = StateTool> {
  threadId: string;
  streamId: string;
  status: StreamOutcomeStatus;
  reason: string | null;
  startedAt: string;
  endedAt: string | null;
  messages: readonly MessageData[];
  /** The text of the last assistant message in `messages`; "" when it has none, such as a call for a tool. */
  text: string;
  /** Every tool run of this execution, as `RuntimeState.tools`; `progress` is live only, so it is null here. */
  tools: readonly Tool[];
  output: Output | null;
  usage: UsageSummary;
  interrupt: Interrupt | null;
  error: ErrorInfo | null;
}

export interface StreamRecord {
  agentId: string;
  directAgentId?: string;
  outputMessageIds: readonly string[];
  id: string;
  threadId: string;
  scope: Scope;
  triggerMessageId: string | null;
  status: StreamStatus;
  reason: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  error: ErrorInfo | null;
  directUsage: UsageSummary;
  output: JsonValue | null;
}

export interface UsageSummary {
  metrics: Record<TokenMetric, UsageMetricSummary>;
}

export type TokenMetric = "inputTokens" | "uncachedInputTokens" | "outputTokens" | "reasoningOutputTokens" | "cacheReadInputTokens" | "cacheWriteInputTokens" | "totalTokens";

export interface UsageMetricSummary {
  knownTotal: number | null;
  knownAttempts: number;
  totalAttempts: number;
  coverage: "complete" | "partial" | "unavailable";
}

export interface SessionModelInfo {
  readonly id: string;
  readonly name: string;
  readonly profile: Readonly<ModelProfile>;
}

export interface ModelProfile extends ModelRef {
  name: string | null;
  contextWindow: number | null;
  maxInputTokens: number | null;
  maxOutputTokens: number | null;
  capabilities: {
    tools: boolean | null;
    reasoning: boolean | null;
    structuredOutput: boolean | null;
    imageInput: boolean | null;
    audioInput: boolean | null;
    audioOutput: boolean | null;
  };
  pricing: ModelPricing | null;
  metadata: ProfileMetadata;
}

export interface ModelPricing {
  currency: string;
  basis: "million-tokens";
  type: "flat" | "tiered";
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
  tiers?: readonly {
    condition: JsonValue;
    rates: JsonValue;
  }[];
}

export interface ProfileMetadata {
  completeness: "complete" | "partial" | "unavailable";
  freshness: "fresh" | "stale" | "unknown";
  fetchedAt: string | null;
  sourceRevision: string | null;
  provenance: Readonly<Record<string, string>>;
}

export interface SessionRecord {
  id: string;
  agentId: string;
  scope: Scope;
  metadata: JsonObject;
  selectedThreadId: string | null;
  selectedModel: StoredModelSelection;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface StoredModelSelection {
  ref: ModelRef;
  options?: JsonObject;
  connection?: ModelConnectionDescriptor;
}

export interface ModelConnectionDescriptor {
  providerId: string;
  connectionId: string;
  protocol: string;
  endpoint: string;
}

export interface ThreadInfo {
  id: string;
  scope: Scope;
  metadata: JsonObject;
  revision: number;
  currentCheckpointId: string;
  activeStreamId: string | null;
  createdAt: string;
  updatedAt: string;
  parentThreadId: string | null;
  sourceCheckpointId: string | null;
  deleted: boolean;
}

export interface StreamLimits {
  maxTurns: number;
  maxModelAttempts: number;
  maxToolCalls: number;
  outputRetries: number;
}

export interface Instruction {
  readonly sections: readonly InstructionSection[];
}

export interface InstructionSection {
  readonly id: string;
  readonly content: string;
  /** Lower values come first; omitted values compare as zero. IDs break ties. */
  readonly order?: number;
}

export interface Checkpoint {
  id: string;
  threadId: string;
  parentCheckpointId: string | null;
  revision: number;
  schemaVersion: 1;
  createdAt: string;
  state: ThreadState;
  execution: ExecutionPosition | null;
  cause: CheckpointCause;
}

export interface ThreadState {
  instructions: Instruction | null;
  scope: Scope;
  metadata: JsonObject;
  messages: readonly MessageData[];
  pluginStates: readonly PluginStateSnapshot[];
}

export interface PluginStateSnapshot {
  pluginId: string;
  namespace: string;
  ownerType: "thread" | "stream" | "turn" | "agent" | "session";
  ownerId: string;
  version: number;
  revision: number;
  data: JsonValue;
}

export interface ExecutionPosition {
  pendingSignals?: readonly MessageData[];
  timing?: {
    completedActiveMs: number;
    segmentOpen: boolean;
    complete: boolean;
  };
  streamId: string;
  turnId: string | null;
  phase: ExecutionPhase;
  model: ModelRef;
  modelConnection?: ModelConnectionDescriptor;
  modelOptions?: JsonObject;
  baseInstructions: Instruction;
  pendingToolExecutionIds: readonly string[];
  pendingInterruptId: string | null;
  handlerCursor: HandlerCursor | null;
  budgets: StreamBudgetState;
  registryManifest: readonly RegistrationRequirement[];
  context: JsonObject | null;
  output: ExecutionOutput | null;
}

export interface ExecutionOutput {
  jsonSchema: JsonObject;
  wrapped: boolean;
  fingerprint: string;
}

export type ExecutionPhase = "BeforeTurn" | "BeforeModel" | "ModelPending" | "BeforeTool" | "ToolPending" | "TurnBoundary" | "Suspended";

export interface HandlerCursor {
  eventId: string;
  handlerId: string;
  nextIndex: number;
  payload: JsonValue;
  decisions: readonly JsonValue[];
}

export interface StreamBudgetState {
  turns: number;
  modelAttempts: number;
  toolCalls: number;
  outputRetries: number;
  limits: StreamLimits;
}

export interface RegistrationRequirement {
  pluginId: string;
  kind: string;
  id: string;
  version: number;
  requiredForContinuation: boolean;
  pluginVersion?: number;
  configurationId?: string | null;
}

export type CheckpointCause = "ThreadCreated" | "InputCommitted" | "MessageCommitted" | "ExecutionTransition" | "PluginStateCommitted" | "Suspended" | "Resumed" | "Terminal" | "ForkCreated";

export interface CheckpointInfo {
  id: string;
  threadId: string;
  revision: number;
  createdAt: string;
  cause: CheckpointCause;
  forkable: boolean;
  unsafeReason: string | null;
}

export interface HistoryDataPage extends Page<MessageData> {
  checkpointId: string;
  revision: number;
}

export interface Page<T> {
  items: readonly T[];
  nextCursor: string | null;
}

export interface TurnRecord {
  id: string;
  streamId: string;
  scope: Scope;
  index: number;
  contextRevision: number;
  assistantMessageId: string | null;
  status: TurnStatus;
  reason: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  error: ErrorInfo | null;
  usage: UsageSummary;
}

export interface ModelAttemptRecord {
  id: string;
  turnId: string;
  streamId: string;
  scope: Scope;
  callId: string;
  attemptIndex: number;
  purpose: "primary" | "auxiliary";
  parentToolExecutionId: string | null;
  providerId: string;
  modelId: string;
  providerRequestId: string | null;
  responseMessageId: string | null;
  contextRevision: number;
  startedAt: string;
  firstOutputAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  timeToFirstOutputMs: number | null;
  status: ModelAttemptStatus;
  finishReason: string | null;
  error: ErrorInfo | null;
  usage: ModelUsage;
}

export interface ModelUsage extends TokenCounts {
  provenance: Record<TokenMetric, UsageSource>;
  providerDetails?: JsonValue;
}

export type TokenCounts = Record<TokenMetric, number | null>;

export type UsageSource = "provider" | "derived" | "estimated" | "unavailable";

export interface ToolExecutionRecord {
  response?: {
    interruptId: string;
    value: JsonValue;
  };
  id: string;
  turnId: string;
  streamId: string;
  scope: Scope;
  toolCallId: string;
  parentToolExecutionId: string | null;
  toolName: string;
  arguments: JsonObject;
  policyDecision: {
    decision: "allowed" | "denied";
    reason?: string;
  } | null;
  status: ToolExecutionStatus;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  resultMessageId: string | null;
  result: MessageData | null;
  output: JsonValue | null;
  error: ErrorInfo | null;
  idempotencyKey: string | null;
}

export interface StoredRecord {
  readonly id: string;
  readonly namespace: string;
  readonly scope: Scope;
  readonly data: JsonValue;
  readonly createdAt: string;
}

export interface ExecutionReceipt {
  streamId: string;
  threadId: string;
}

export type SendSignalOptions = SignalTarget & {
  content: string | readonly ContentPart[];
  persist?: boolean;
  tagName?: string;
  attributes?: Record<string, string | number | boolean>;
  metadata?: JsonObject;
};

export type SignalTarget = {
  streamId: string;
  threadId?: never;
} | {
  threadId: string;
  streamId?: never;
};

// Graph runs, as `@beavory/graph` stores them; the server never sends a run's checkpoint.
export type GraphRunStatus = "running" | "suspended" | "completed" | "stopped" | "failed" | "cancelled";

export interface GraphInterrupt {
  id: string;
  node: string;
  definitionId: string;
  definitionVersion: number;
  payload: JsonValue;
  responseJsonSchema: JsonObject;
}

export interface GraphRun {
  graphId: string;
  runId: string;
  scope: Scope;
  status: GraphRunStatus;
  version: number;
  input: JsonValue;
  context: JsonObject | null;
  state: JsonObject | null;
  interrupts: GraphInterrupt[];
  /** The ended run's outcome `reason`; null while it runs or is suspended. */
  reason: string | null;
  /** A failed run's error; null otherwise. */
  error: ErrorInfo | null;
  createdAt: string;
  updatedAt: string;
  /** While `running`: until when its writer holds the run. Null otherwise. */
  leaseExpiresAt: string | null;
}

/** An Agent outcome's statuses without `interrupted`; `stopped` means the run reached `maxSteps`. */
export type GraphOutcomeStatus = "completed" | "suspended" | "stopped" | "failed" | "cancelled";
/** What a graph stream's `graph.suspended` or `graph.end` carries; the server never sends its checkpoint. */
export interface GraphOutcome<State = JsonObject, Interrupt = GraphInterrupt> {
  graphId: string;
  runId: string;
  status: GraphOutcomeStatus;
  /** As an Agent outcome's: the cancel reason, `GraphStepLimit` when stopped, the error's code when failed; null otherwise. */
  reason: string | null;
  state: State;
  interrupts: readonly Interrupt[];
  /** A failed run's error; null otherwise. */
  error: ErrorInfo | null;
  startedAt: string;
  endedAt: string | null;
}

export interface GraphStepRecord {
  graphId: string;
  runId: string;
  index: number;
  nodes: string[];
  updates: Record<string, JsonObject>;
  state: JsonObject;
  createdAt: string;
}

/** What every model call of an Agent run was given beside the messages before it. */
export interface AgentRunRequest {
  instructions: Instruction;
  tools: string[];
  modelOptions: JsonObject | null;
  output: ExecutionOutput | null;
}
export interface GraphAgentRecord {
  graphId: string;
  runId: string;
  step: number;
  node: string;
  /** The id of its stream. */
  id: string;
  agentId: string;
  /** True for an Agent with a Controller: its own storage has the rest, under `stream.threadId` and `id`. */
  stored: boolean;
  /** Null when `stored`, or when the run was too large to keep. */
  request: AgentRunRequest | null;
  stream: StreamRecord;
  turns: TurnRecord[];
  modelAttempts: ModelAttemptRecord[];
  toolExecutions: ToolExecutionRecord[];
  /** Null when the run was too large to keep; its tool executions then have no arguments and results. */
  messages: MessageData[] | null;
}
type AgentRecordOf<K extends string, T> = { kind: K; id: string; threadId: string; data: T };
/** What a step of an Agent execution changed. */
export interface AgentRunUpdate {
  streamId: string;
  agentId: string;
  stored: boolean;
  request?: AgentRunRequest;
  records: (AgentRecordOf<"streams", StreamRecord> | AgentRecordOf<"turns", TurnRecord> | AgentRecordOf<"model_attempts", ModelAttemptRecord> | AgentRecordOf<"tool_executions", ToolExecutionRecord>)[];
  messages: MessageData[];
}
