import type { ErrorInfo, JsonObject, JsonValue, Page, PageOptions, Scope, StateQuery } from "@beavory/core";
import type { AgentRunEntry, GraphCheckpoint, GraphInterrupt, StepEntry } from "./events.js";

export const GRAPH_RUN_STATUS = {
  RUNNING: "running",
  SUSPENDED: "suspended",
  COMPLETED: "completed",
  STOPPED: "stopped",
  FAILED: "failed",
  CANCELLED: "cancelled",
} as const;
export type GraphRunStatus = (typeof GRAPH_RUN_STATUS)[keyof typeof GRAPH_RUN_STATUS];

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
  checkpoint: GraphCheckpoint | null;
  /** The ended run's outcome `reason`; null while it runs or is suspended. */
  reason: string | null;
  /** A failed run's error; null otherwise. */
  error: ErrorInfo | null;
  createdAt: string;
  updatedAt: string;
  /** While `running`: until when its writer holds the run; a recover may claim it after this time. Null otherwise. */
  leaseExpiresAt: string | null;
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
/** An Agent run of a node. It is stored with its step, or with the outcome of a run that failed, was cancelled or asks in that step. */
export interface GraphAgentRecord extends AgentRunEntry { graphId: string; runId: string }
/**
 * `context`, when set, replaces the run's stored context: the context a resume ran with. A failed run's reason is its
 * error's code; a cancelled or stopped run has a reason and no error.
 */
export type GraphRunOutcome = (
  | { status: "suspended"; state: JsonObject; interrupts: GraphInterrupt[]; checkpoint: GraphCheckpoint }
  | { status: "completed"; state: JsonObject }
  | { status: "failed"; error: ErrorInfo }
  | { status: "cancelled" | "stopped"; reason: string }
) & { context?: JsonObject | null; /** The Agents that ran in the step the run ended or paused in. */ agents?: readonly AgentRunEntry[] };
export interface CreateGraphRun {
  graphId: string;
  runId?: string;
  scope?: Scope;
  input: JsonValue;
  context?: JsonObject | null;
}
export type GraphRunsQuery = { graphId: string; status?: GraphRunStatus } & StateQuery & PageOptions;

/**
 * Persistence for graph runs. `claim`, `renew`, `step` and `finish` compare-and-set on `version`, which starts at a
 * random value; each applies its rule from `claimGraphRun`, `renewGraphRun`, `stepGraphRun` or `finishGraphRun`. `step` and
 * `finish` store the `agents` they return in the same transaction, and replace one with the same step and id.
 */
export interface GraphStore {
  create(run: CreateGraphRun): Promise<GraphRun>;
  /** Takes a `suspended` or `failed` run, or a `running` one whose lease expired, for a new writer. */
  claim(graphId: string, runId: string, version: number, query?: StateQuery): Promise<GraphRun>;
  /** Extends a `running` run's lease and bumps its version, so a renew and a claim at one version never both win. */
  renew(graphId: string, runId: string, version: number): Promise<GraphRun>;
  step(graphId: string, runId: string, version: number, step: StepEntry<JsonObject>): Promise<GraphRun>;
  finish(graphId: string, runId: string, version: number, outcome: GraphRunOutcome): Promise<GraphRun>;
  get(graphId: string, runId: string, query?: StateQuery): Promise<GraphRun | null>;
  list(query: GraphRunsQuery): Promise<Page<GraphRun>>;
  steps(graphId: string, runId: string, query?: StateQuery & PageOptions): Promise<Page<GraphStepRecord>>;
  /** The Agents its nodes ran, by step, then start and id. */
  agents(graphId: string, runId: string, query?: StateQuery & PageOptions): Promise<Page<GraphAgentRecord>>;
  delete(graphId: string, runId: string, query?: StateQuery): Promise<boolean>;
  close(): Promise<void>;
}
