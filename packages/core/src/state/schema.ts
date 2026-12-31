import type { Instruction } from "../instructions/instruction.js";
import type { JsonObject, JsonValue } from "../helpers/json.js";
import type { MessageData } from "../messages/message.js";
import type {
  ModelRef,
  ModelConnectionDescriptor,
} from "../models/contract.js";
import type {
  StreamRecord,
  StreamStatus,
  TurnRecord,
  ModelAttemptRecord,
  ToolExecutionRecord,
} from "../trace/records.js";
export type Scope = Readonly<Record<string, string | number | boolean>>;
export interface PluginStateSnapshot {
  pluginId: string;
  namespace: string;
  ownerType: "thread" | "stream" | "turn" | "agent" | "session";
  ownerId: string;
  version: number;
  revision: number;
  data: JsonValue;
}
export interface ThreadState {
  instructions: Instruction | null;
  scope: Scope;
  metadata: JsonObject;
  messages: readonly MessageData[];
  pluginStates: readonly PluginStateSnapshot[];
}
export const ExecutionPhase = {
  BeforeTurn: "BeforeTurn",
  BeforeModel: "BeforeModel",
  ModelPending: "ModelPending",
  BeforeTool: "BeforeTool",
  ToolPending: "ToolPending",
  TurnBoundary: "TurnBoundary",
  Suspended: "Suspended",
} as const;
export type ExecutionPhase =
  (typeof ExecutionPhase)[keyof typeof ExecutionPhase];
export interface StreamLimits {
  maxTurns: number;
  maxModelAttempts: number;
  maxToolCalls: number;
  /** Repair turns after a final answer fails the output schema; 0 turns repair off. */
  outputRetries: number;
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
export interface HandlerCursor {
  eventId: string;
  handlerId: string;
  nextIndex: number;
  payload: JsonValue;
  decisions: readonly JsonValue[];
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
  /** The call's `disabledTools`; absent when it gave none. */
  disabledTools?: readonly string[];
  baseInstructions: Instruction;
  pendingToolExecutionIds: readonly string[];
  pendingInterruptId: string | null;
  handlerCursor: HandlerCursor | null;
  budgets: StreamBudgetState;
  registryManifest: readonly RegistrationRequirement[];
  /** The admitted context; kept while the execution lives, not a secret store. */
  context: JsonObject | null;
  /** The structured output requested at admission; null without an outputSchema. */
  output: ExecutionOutput | null;
}
/** The property that carries the answer when the outputSchema's root is not an object, which providers cannot take as a root. */
export const OUTPUT_WRAPPER_KEY = "value";
/** Message metadata key (value `true`) on the user message core adds to ask the model again after its answer failed the outputSchema, so a UI can hide it. */
export const OUTPUT_REPAIR_METADATA_KEY = "beavoryOutputRepair";
/** How `stream.started`/`stream.resumed` describe the structured output: the model writes the schema itself, or `{ value: <schema> }` for a root that is not an object. */
export const STRUCTURED_OUTPUT = { OBJECT: "object", WRAPPED: "wrapped" } as const;
export type StructuredOutputMode = (typeof STRUCTURED_OUTPUT)[keyof typeof STRUCTURED_OUTPUT];
/** A Zod schema cannot be stored, so an execution keeps its JSON Schema and that schema's fingerprint. */
export interface ExecutionOutput {
  jsonSchema: JsonObject;
  /** True when the root was not an object, so jsonSchema is `{ value: <schema> }` and the answer is unwrapped. */
  wrapped: boolean;
  fingerprint: string;
}
export const INTERRUPT_STATUS = {
  PENDING: "pending",
  RESOLVED: "resolved",
  CANCELLED: "cancelled",
} as const;
export type InterruptStatus = (typeof INTERRUPT_STATUS)[keyof typeof INTERRUPT_STATUS];
export type CheckpointCause =
  | "ThreadCreated"
  | "InputCommitted"
  | "MessageCommitted"
  | "ExecutionTransition"
  | "PluginStateCommitted"
  | "Suspended"
  | "Resumed"
  | "Terminal"
  | "ForkCreated";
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
export interface ThreadInfo {
  id: string;
  /** The Agent that created or forked the Thread; `null` when a backend's Thread was written without one. */
  agentId: string | null;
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
export interface RecordTypes {
  streams: StreamRecord;
  turns: TurnRecord;
  model_attempts: ModelAttemptRecord;
  tool_executions: ToolExecutionRecord;
  interrupts: InterruptRecord;
}
export type RecordKind = keyof RecordTypes;
export type RecordEntry = {
  [K in RecordKind]: {
    kind: K;
    id: string;
    threadId: string;
    data: RecordTypes[K];
  };
}[RecordKind];
export interface PageOptions {
  cursor?: string;
  limit?: number;
}
export interface StateQuery {
  scope?: Scope;
}
export interface Page<T> {
  items: readonly T[];
  nextCursor: string | null;
}

export interface HistoryOptions extends PageOptions {
  atCheckpointId?: string;
}
export interface HistoryDataPage extends Page<MessageData> {
  checkpointId: string;
  revision: number;
}
export interface CheckpointInfo {
  id: string;
  threadId: string;
  revision: number;
  createdAt: string;
  cause: CheckpointCause;
  forkable: boolean;
  unsafeReason: string | null;
}
export interface RecordQuery extends PageOptions {
  streamId?: string;
  turnId?: string;
  status?: string;
  atCheckpointId?: string;
}
/** Executions of one Agent on every Thread that matches the scope. */
export interface StreamsQuery extends StateQuery, PageOptions {
  agentId: string;
  status?: StreamStatus;
}
/** `owned`: a live process holds the Thread. A `running` execution that is not owned was cut off and can be recovered. */
export type ListedStream = StreamRecord & { owned: boolean };
export interface StoredModelSelection {
  ref: ModelRef;
  options?: JsonObject;
  connection?: ModelConnectionDescriptor;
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
