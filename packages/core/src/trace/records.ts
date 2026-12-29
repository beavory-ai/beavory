import type { ErrorInfo } from "../errors.js";
import type { JsonObject, JsonValue, Clock, IdGenerator } from "../helpers/json.js";
import type { MessageData } from "../messages/message.js";
import { normalizeUsage, type ModelUsage, type UsageSummary } from "./usage.js";
import type { Checkpoint, Scope } from "../state/schema.js";
import type { ModelRef } from "../models/contract.js";

export const TOOL_OUTCOME_UNKNOWN = "ToolOutcomeUnknown";

/** @internal Creates a record only within an active turn. */
export function createModelAttempt(
  context: { ids: IdGenerator; clock: Clock },
  checkpoint: Checkpoint,
  model: ModelRef,
  purpose: ModelAttemptRecord["purpose"],
  parentToolExecutionId: string | null = null,
): ModelAttemptRecord {
  return {
    id: context.ids.next("attempt"),
    turnId: checkpoint.execution!.turnId!,
    streamId: checkpoint.execution!.streamId,
    scope: checkpoint.state.scope,
    callId: context.ids.next("call"),
    attemptIndex: 0,
    purpose,
    parentToolExecutionId,
    providerId: model.providerId,
    modelId: model.modelId,
    providerRequestId: null,
    responseMessageId: null,
    contextRevision: checkpoint.revision,
    startedAt: context.clock.now(),
    firstOutputAt: null,
    endedAt: null,
    durationMs: null,
    timeToFirstOutputMs: null,
    status: "running",
    finishReason: null,
    error: null,
    usage: normalizeUsage({}),
  };
}
export const STREAM_STATUS = {
  PENDING: "pending",
  RUNNING: "running",
  SUSPENDED: "suspended",
  INTERRUPTED: "interrupted",
  COMPLETED: "completed",
  STOPPED: "stopped",
  FAILED: "failed",
  CANCELLED: "cancelled",
} as const;
export type StreamStatus = (typeof STREAM_STATUS)[keyof typeof STREAM_STATUS];
/** Why an Agent stopped: an exhausted limit, or a policy that stopped it without a reason of its own. */
export const STOP_REASON = {
  MAX_TURNS: "MaxTurns",
  MAX_MODEL_ATTEMPTS: "MaxModelAttempts",
  MAX_TOOL_CALLS: "MaxToolCalls",
  POLICY_STOPPED: "PolicyStopped",
} as const;
/** Statuses after which a Stream holds no execution position. */
export const TERMINAL_STREAM_STATUSES: readonly StreamStatus[] = [
  STREAM_STATUS.COMPLETED, STREAM_STATUS.FAILED, STREAM_STATUS.STOPPED, STREAM_STATUS.CANCELLED,
];
/** Statuses a Stream outcome reports; a suspended or interrupted Stream may resume. */
export const STREAM_OUTCOME_STATUS = {
  COMPLETED: "completed",
  STOPPED: "stopped",
  FAILED: "failed",
  CANCELLED: "cancelled",
  SUSPENDED: "suspended",
  INTERRUPTED: "interrupted",
} as const;
export type StreamOutcomeStatus = (typeof STREAM_OUTCOME_STATUS)[keyof typeof STREAM_OUTCOME_STATUS];
export const TURN_STATUS = {
  RUNNING: "running",
  COMPLETED: "completed",
  STOPPED: "stopped",
  FAILED: "failed",
  CANCELLED: "cancelled",
} as const;
export type TurnStatus = (typeof TURN_STATUS)[keyof typeof TURN_STATUS];
export const MODEL_ATTEMPT_STATUS = {
  RUNNING: "running",
  SUCCEEDED: "succeeded",
  FAILED: "failed",
  CANCELLED: "cancelled",
  INTERRUPTED: "interrupted",
} as const;
export type ModelAttemptStatus = (typeof MODEL_ATTEMPT_STATUS)[keyof typeof MODEL_ATTEMPT_STATUS];
export const TOOL_EXECUTION_STATUS = {
  PENDING: "pending",
  SUSPENDED: "suspended",
  RESUMING: "resuming",
  RUNNING: "running",
  SUCCEEDED: "succeeded",
  FAILED: "failed",
  DENIED: "denied",
  CANCELLED: "cancelled",
  INTERRUPTED: "interrupted",
} as const;
export type ToolExecutionStatus = (typeof TOOL_EXECUTION_STATUS)[keyof typeof TOOL_EXECUTION_STATUS];
export interface StreamRecord {
  /** The Agent that executes it, whether its own call or a Session runs it. */
  agentId: string;
  /** The Agent whose own call runs this execution, so its `abort()` can end it; absent when a Session runs it. */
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
  /** The structured output, set only when the stream completed with an outputSchema. */
  output: JsonValue | null;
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
export interface ToolExecutionRecord {
  response?: { interruptId: string; value: JsonValue };
  id: string;
  turnId: string;
  streamId: string;
  scope: Scope;
  toolCallId: string;
  parentToolExecutionId: string | null;
  toolName: string;
  arguments: JsonObject;
  policyDecision: { decision: "allowed" | "denied"; reason?: string } | null;
  status: ToolExecutionStatus;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  resultMessageId: string | null;
  result: MessageData | null;
  /** The value the tool returned after outputSchema parsing; null for a ToolMessage result, a failure or a suspension. */
  output: JsonValue | null;
  error: ErrorInfo | null;
  idempotencyKey: string | null;
}
