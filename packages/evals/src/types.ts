import type { ContentPart, ErrorInfo, Instruction, JsonObject, JsonValue, MessageData, ModelRef, ModelResponse, Scope, UsageSummary } from "@beavory/core";

/** What a tool returned, or its failure, for a call with these arguments or with any. A tool that Code Mode calls is named by its path, `<namespace>.<tool>`. */
export type SavedToolResult = { tool: string } & ({ arguments: JsonObject; anyArguments?: false } | { arguments?: undefined; anyArguments: true })
  & ({ output: JsonValue; error?: undefined } | { output?: undefined; error: string });

/** The answer to a question of the agent's plugins or real tools. It fits a call of `tool` with equal `arguments`, or without a tool an equal `payload`. */
export interface SavedApproval {
  /** The interruption's definition id. */
  interruption: string;
  tool?: string;
  arguments?: JsonObject;
  payload?: JsonValue;
  value: JsonValue;
}

/** Each entry is one check that passes or fails. */
export interface Expected {
  /** Texts the answer has, without regard to case. */
  includes?: string[];
  excludes?: string[];
  /** Calls the tools got, also those that failed there; `arguments` lists only those that must be equal. */
  calls?: { tool: string; arguments?: JsonObject }[];
  /** `calls` must happen in this order; others may lie between. */
  callsInOrder?: boolean;
  /** Tools the agent must not try to call. */
  notCalls?: string[];
  /** A model answer. It is not compared; `judge` and own scorers receive it. */
  answer?: JsonValue;
}

export interface EvalDataset {
  id: string;
  scope: Scope;
  agentId: string;
  description: string | null;
  scorers: string[];
  createdAt: string;
  updatedAt: string;
}

export interface EvalCaseContent {
  input: string | MessageData[];
  context: JsonObject | null;
  toolResults: SavedToolResult[];
  approvals: SavedApproval[];
  expected: Expected;
  metadata: JsonObject | null;
}
export interface EvalCase extends EvalCaseContent {
  id: string;
  datasetId: string;
  /** The dataset's. */
  scope: Scope;
  createdAt: string;
  updatedAt: string;
}

export const EVAL_EXPERIMENT_STATUS = {
  RUNNING: "running",
  WAITING: "waiting",
  COMPLETED: "completed",
  CANCELLED: "cancelled",
  FAILED: "failed",
} as const;
export type EvalExperimentStatus = (typeof EVAL_EXPERIMENT_STATUS)[keyof typeof EVAL_EXPERIMENT_STATUS];

export interface ScorerDescription {
  id: string;
  min: number | null;
  judge: { model: ModelRef; criteria: string } | null;
}

export interface EvalSummary {
  /** Cases times repetitions. */
  total: number;
  passed: number;
  failed: number;
  errors: number;
  waiting: number;
  /** Of `passed`: those that had nothing to check. */
  unchecked: number;
  usage: UsageSummary;
  judgeUsage: UsageSummary;
}

export interface EvalExperiment {
  id: string;
  datasetId: string;
  agentId: string;
  /** The dataset's. The agent runs in it. */
  scope: Scope;
  status: EvalExperimentStatus;
  version: number;
  /** While `running`: until when its process holds it. After that `continue` may take it. Null otherwise. */
  leaseExpiresAt: string | null;
  model: ModelRef;
  modelOptions: JsonObject | null;
  instructions: Instruction;
  tools: string[];
  realTools: string[];
  /** Of instructions and tool definitions; `continue` needs it unchanged. */
  agentDigest: string;
  scorers: ScorerDescription[];
  repeat: number;
  /** The dataset's cases when it started. */
  caseIds: string[];
  summary: EvalSummary;
  /** A failed experiment's error; null otherwise. */
  error: ErrorInfo | null;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
}

/** What changes while an experiment runs. A store writes only this for a result, so its cost does not follow the number of cases. */
export type EvalProgress = Pick<EvalExperiment, "id" | "scope" | "status" | "version" | "leaseExpiresAt" | "summary" | "error" | "updatedAt" | "endedAt">;

export type EvalWaitingFor =
  | { kind: "tool"; tool: string; arguments: JsonObject }
  | { kind: "approval"; interruption: string; tool: string | null; arguments: JsonObject | null; payload: JsonValue; responseJsonSchema: JsonObject };

export interface EvalScore {
  scorer: string;
  /** From 0 to 1. */
  score: number;
  /** Null for a number without a `min`: information only. */
  passed: boolean | null;
  reason: string | null;
}
export interface EvalCheck {
  kind: "includes" | "excludes" | "call" | "order" | "notCall";
  expected: JsonValue;
  passed: boolean;
}
export interface EvalToolCall {
  /** Its name, or the path of a tool that Code Mode called. */
  toolName: string;
  arguments: JsonObject;
  /** `denied`: a plugin or a person refused it, so the tool never got it. */
  status: "succeeded" | "failed" | "denied";
  output: JsonValue | null;
  /** Why it failed or was denied; null for a successful call. */
  error: string | null;
  /** It ran for real, being named in `realTools`. */
  real: boolean;
}

export const EVAL_RESULT_STATUS = { PASSED: "passed", FAILED: "failed", ERROR: "error", WAITING: "waiting" } as const;
export type EvalResultStatus = (typeof EVAL_RESULT_STATUS)[keyof typeof EVAL_RESULT_STATUS];

export interface EvalResult {
  id: string;
  experimentId: string;
  caseId: string;
  /** From 0. */
  repetition: number;
  scope: Scope;
  status: EvalResultStatus;
  /** The case as it was; null when it was deleted before this result ran. */
  case: EvalCaseContent | null;
  text: string;
  output: JsonValue | null;
  /** Null when the result was too large to keep them. */
  messages: MessageData[] | null;
  tools: EvalToolCall[];
  checks: EvalCheck[];
  scores: EvalScore[];
  waitingFor: EvalWaitingFor[];
  usage: UsageSummary;
  judgeUsage: UsageSummary;
  durationMs: number;
  error: ErrorInfo | null;
  createdAt: string;
}

/** The score a scorer or a user gave to a real run. */
export interface EvalRunScore {
  id: string;
  agentId: string;
  streamId: string;
  threadId: string;
  /** The run's. */
  scope: Scope;
  /** Null for a user's feedback. */
  scorer: string | null;
  /** From 0 to 1; null when the scorer broke. */
  score: number | null;
  /** Null for a number without a `min`: information only. Feedback passes from 0.5. */
  passed: boolean | null;
  /** The scorer's reason, or the user's comment. */
  reason: string | null;
  /** The judge's tokens. */
  usage: UsageSummary;
  error: ErrorInfo | null;
  /** When the run started. */
  ranAt: string;
  createdAt: string;
}
/** The scores of the runs that started on one day. */
export interface EvalScoreDay {
  /** In UTC, as `2026-12-30`. */
  day: string;
  /** Null for users' feedback. */
  scorer: string | null;
  /** Scores without those that broke. */
  count: number;
  average: number | null;
  failed: number;
  errors: number;
}

/** Up to where the runs of an agent in a scope are scored. */
export interface EvalMonitorPosition {
  /** Every run that started before it was looked at. */
  scannedTo: string;
  /** The runs from `scannedTo` on that are done. */
  recent: { id: string; at: string }[];
  /** Runs to look at again. `waitsFor`: it had not ended, or failed and may be recovered; null when it can be scored. `scorers`: only these are left; null for all. */
  pending: { id: string; at: string; tries: number; scorers: string[] | null; waitsFor: "end" | "recovery" | null }[];
}
export interface EvalMonitor extends EvalMonitorPosition {
  id: string;
  agentId: string;
  scope: Scope;
  version: number;
  /** Until when a pass holds it; null when none does. */
  leaseExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What a waiting result already paid for, given to it again when it continues. */
export interface EvalReplay {
  /** Tokens of model answers that no longer fit the run; they stay in its usage. */
  unusedUsage: UsageSummary;
  /** Model answers with the digest of their request. */
  models: { request: string; response: ModelResponse }[];
  /** What the real tools did, in the order of their calls. */
  tools: { tool: string; arguments: JsonObject; result: { output: JsonValue } | { content: ContentPart[] } | { error: string } | { suspended: JsonValue } }[];
}
