import type { JsonObject, JsonValue } from "@tessar/core";
import type { CHECKPOINT_VERSION } from "./engine.js";

export const GRAPH_EVENT = {
  STEP_START: "step.start",
  NODE_END: "node.end",
  NODE_PROGRESS: "node.progress",
  STEP_END: "step.end",
  SUSPENDED: "graph.suspended",
  COMPLETED: "graph.completed",
} as const;

/** `U` is the update type: for an `append` field an update may be one item, not the stored array. */
export interface StepEntry<S, U = Record<string, unknown>> {
  index: number;
  nodes: string[];
  updates: Record<string, U>;
  state: S;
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
export interface CompletedResult<S, U = Record<string, unknown>> {
  status: "completed";
  state: S;
  steps: StepEntry<S, U>[];
}
export interface SuspendedResult<S, U = Record<string, unknown>> {
  status: "suspended";
  state: S;
  steps: StepEntry<S, U>[];
  interrupts: GraphInterrupt[];
  checkpoint: GraphCheckpoint;
}
export type GraphResult<S, U = Record<string, unknown>> = CompletedResult<S, U> | SuspendedResult<S, U>;

export type GraphEvent<S, U = Record<string, unknown>> =
  | { type: "step.start"; step: number; nodes: string[] }
  | { type: "node.end"; step: number; node: string; update: U }
  | { type: "node.progress"; step: number; node: string; progress: JsonValue }
  | { type: "step.end"; step: number; state: S }
  | { type: "graph.suspended"; result: SuspendedResult<S, U> }
  | { type: "graph.completed"; result: CompletedResult<S, U> };

/** `Context` is what `context` takes: the contextSchema input on a graph's own methods. */
export interface RunOptions<Context = unknown> {
  signal?: AbortSignal;
  maxSteps?: number;
  /** Parsed by the graph's contextSchema (InvalidData, target `context`); a graph without one takes none (InvalidConfiguration). */
  context?: Context;
}
