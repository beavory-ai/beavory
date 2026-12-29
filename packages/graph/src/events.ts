import type {
  ErrorInfo, ExecutionOutput, Instruction, JsonObject, JsonValue, MessageData, ModelAttemptRecord, Scope, StreamRecord, ToolExecutionRecord, TurnRecord,
} from "@beavory/core";
import type { AgentRunUpdate } from "./agent-runs.js";
import type { CHECKPOINT_VERSION } from "./engine.js";
import type { GraphStore } from "./store.js";

export const GRAPH_EVENT = {
  STARTED: "graph.started",
  STEP_START: "step.start",
  NODE_END: "node.end",
  NODE_PROGRESS: "node.progress",
  NODE_AGENT: "node.agent",
  STEP_END: "step.end",
  SUSPENDED: "graph.suspended",
  END: "graph.end",
} as const;

/** The Agent outcome's statuses, without `interrupted`: a graph node has no unknown outcome. */
export const GRAPH_OUTCOME_STATUS = {
  COMPLETED: "completed",
  SUSPENDED: "suspended",
  /** The run reached `maxSteps`, as an Agent stops at a limit. */
  STOPPED: "stopped",
  FAILED: "failed",
  CANCELLED: "cancelled",
} as const;
export type GraphOutcomeStatus = (typeof GRAPH_OUTCOME_STATUS)[keyof typeof GRAPH_OUTCOME_STATUS];
/** Why a `stopped` run stopped, as an Agent's `MaxTurns`: a stop reason, not an error code. */
export const GRAPH_STOP_REASON = { STEP_LIMIT: "GraphStepLimit" } as const;

/** A step as `GraphStore.step` records it. `U` is the update type: for an `append` field an update may be one item, not the stored array. */
export interface StepEntry<S, U = Record<string, unknown>> {
  index: number;
  nodes: string[];
  updates: Record<string, U>;
  state: S;
  /** The Agents that its nodes ran. */
  agents?: readonly AgentRunEntry[];
}
/** What every model call of an Agent run was given beside the messages before it. */
export interface AgentRunRequest {
  instructions: Instruction;
  tools: string[];
  modelOptions: JsonObject | null;
  output: ExecutionOutput | null;
}
/** One run of an Agent that a node called with its `ctx.signal`. */
export interface AgentRunEntry {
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
export interface GraphInterrupt {
  id: string;
  node: string;
  definitionId: string;
  definitionVersion: number;
  /** The payloadSchema's output; null without a payloadSchema. */
  payload: JsonValue;
  /** The JSON Schema the answer must match: the interruption's responseSchema input side. */
  responseJsonSchema: JsonObject;
}
export interface GraphCheckpoint {
  version: typeof CHECKPOINT_VERSION;
  graphId: string;
  step: number;
  state: JsonObject;
  /** The run's parsed context; null for a graph without a contextSchema. */
  context: JsonObject | null;
  joins: string[][];
  pending: { nodes: string[]; updates: Record<string, JsonObject>; suspended: GraphInterrupt[] };
}

/** The shape of `GraphOutcome`: `State` is the graph's state, `Interrupt` its interrupt view. */
export interface GraphOutcomeShape<State, Interrupt> {
  graphId: string;
  runId: string;
  status: GraphOutcomeStatus;
  /**
   * Why the run ended, as an Agent outcome's `reason`: the cancel reason of a cancelled run (core's default for one
   * without a string reason), `GraphStepLimit` for a stopped run and the error's code for a failed run; null otherwise.
   */
  reason: string | null;
  /** The last merged state; for a failed, stopped or cancelled run, the state before the step that did not run or finish. */
  state: State;
  /** The pending interrupts of a suspended run; empty otherwise. */
  interrupts: readonly Interrupt[];
  /** Set only for a suspended run; continue it with `{ resume: { checkpoint, answers } }`. In process only, never on the wire. */
  checkpoint: GraphCheckpoint | null;
  /** Why a failed run failed; null otherwise, a cancelled or stopped run included, as for an Agent. */
  error: ErrorInfo | null;
  startedAt: string;
  /** Null while the run is suspended. */
  endedAt: string | null;
}

/** The shape of `GraphEvent`: `Progress` is the union of `{ node, progress }` pairs the graph's nodes report. */
export type GraphEventShape<State, Update, Progress extends { node: string }, Interrupt> =
  | { type: "graph.started"; graphId: string; runId: string; startedAt: string }
  | { type: "step.start"; step: number; nodes: string[] }
  | ({ type: "node.progress"; step: number } & Progress)
  /** What a step of an Agent changed that the node called with `ctx.signal`. */
  | { type: "node.agent"; step: number; node: string; agent: AgentRunUpdate }
  | { type: "node.end"; step: number; node: string; update: Update }
  | { type: "step.end"; step: number; state: State }
  | { type: "graph.suspended"; outcome: GraphOutcomeShape<State, Interrupt> }
  /** Completed, stopped, failed or cancelled. */
  | { type: "graph.end"; outcome: GraphOutcomeShape<State, Interrupt> };

/** The second argument of `run` and `stream`. `Context` is what `context` takes: the contextSchema input. */
export interface GraphCallOptions<Context = unknown> {
  /** Stores the run, its steps and its outcome; a resume by `runId` reads the run from it. */
  store?: GraphStore;
  /** The new stored run's id, so a retried call does not create it twice; needs `store`. Generated otherwise. */
  runId?: string;
  /** The stored run's scope; needs `store`. */
  scope?: Scope;
  /** Parsed by the graph's contextSchema (InvalidData, target `context`); a graph without one takes none (InvalidConfiguration). */
  context?: Context;
  /** Aborting it ends the run `cancelled`, also after a stream's consumer stopped reading. */
  signal?: AbortSignal;
  maxSteps?: number;
}

/** Continues a suspended run: a stored one by `runId` (needs `store`), or one from its checkpoint. */
export type GraphResumeTarget<Answer = { interrupt: { id: string }; value: JsonValue }> =
  ({ runId: string } | { checkpoint: GraphCheckpoint }) & { answers: readonly Answer[] };
