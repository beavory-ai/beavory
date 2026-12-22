import { assertStorableJson, immutable, normalizeScope, randomIds, requireId, systemClock, type JsonObject } from "@tessar/core";
import { GRAPH_ERROR_CODE, graphError } from "./errors.js";
import type { StepEntry } from "./events.js";
import {
  GRAPH_RUN_STATUS,
  type CreateGraphRun,
  type GraphRun,
  type GraphRunOutcome,
  type GraphRunStatus,
  type GraphStepRecord,
} from "./store.js";

const RUN_ID_KIND = "run";
// Fits a 32-bit INTEGER column with room for 2^30 writes.
const MAX_INITIAL_VERSION = 2 ** 30;

/*
 * Run transitions shared by every GraphStore. A store reads the current run, calls one of these
 * and writes the result atomically; each check fails with GraphRunConflict, or InvalidData for data a store
 * cannot keep, before anything changes.
 */

export function prepareGraphRun(run: CreateGraphRun): GraphRun {
  requireId(run.graphId, "graph id");
  const runId = requireId(run.runId ?? randomIds.next(RUN_ID_KIND), "run id");
  const now = systemClock.now();
  return storable<GraphRun>({
    graphId: run.graphId, runId, scope: normalizeScope(run.scope), status: GRAPH_RUN_STATUS.RUNNING,
    // A random start keeps a writer of a deleted run from matching a replacement with the same runId.
    version: Math.floor(Math.random() * MAX_INITIAL_VERSION) + 1,
    input: run.input, context: run.context ?? null, state: null, interrupts: [], checkpoint: null, error: null, createdAt: now, updatedAt: now,
  });
}

export function claimGraphRun(run: GraphRun, version: number): GraphRun {
  expectRun(run, version, GRAPH_RUN_STATUS.SUSPENDED);
  return next({ ...run, status: GRAPH_RUN_STATUS.RUNNING });
}

export function stepGraphRun(run: GraphRun, version: number, step: StepEntry<JsonObject>): { run: GraphRun; step: GraphStepRecord } {
  expectRun(run, version, GRAPH_RUN_STATUS.RUNNING);
  const record = storable<GraphStepRecord>({
    graphId: run.graphId, runId: run.runId, index: step.index, nodes: step.nodes, updates: step.updates as Record<string, JsonObject>,
    state: step.state, createdAt: systemClock.now(),
  });
  return { run: next({ ...run, state: step.state }), step: record };
}

export function finishGraphRun(run: GraphRun, version: number, outcome: GraphRunOutcome): GraphRun {
  expectRun(run, version, GRAPH_RUN_STATUS.RUNNING);
  const context = outcome.context === undefined ? run.context : outcome.context;
  if (outcome.status === GRAPH_RUN_STATUS.SUSPENDED)
    return next({ ...run, status: outcome.status, context, state: outcome.state, interrupts: outcome.interrupts, checkpoint: outcome.checkpoint });
  if (outcome.status === GRAPH_RUN_STATUS.COMPLETED)
    return next({ ...run, status: outcome.status, context, state: outcome.state, interrupts: [], checkpoint: null });
  return next({ ...run, status: outcome.status, context, interrupts: [], checkpoint: null, error: outcome.error });
}

export const graphRunNotFound = (runId: string): never => graphError(GRAPH_ERROR_CODE.RUN_NOT_FOUND, "Run not found: " + runId);
export const graphRunAlreadyExists = (runId: string): never => graphError(GRAPH_ERROR_CODE.RUN_CONFLICT, "Run already exists: " + runId);
export const graphStepAlreadyExists = (runId: string, index: number): never =>
  graphError(GRAPH_ERROR_CODE.RUN_CONFLICT, `Step ${index} is already stored for run ${runId}`, { index });

function expectRun(run: GraphRun, version: number, status: GraphRunStatus): void {
  if (run.version !== version || run.status !== status)
    graphError(GRAPH_ERROR_CODE.RUN_CONFLICT, `Run ${run.runId} is ${run.status} at version ${run.version}`, { status: run.status, version: run.version });
}

function next(run: GraphRun): GraphRun {
  return storable<GraphRun>({ ...run, version: run.version + 1, updatedAt: systemClock.now() });
}

/** An immutable copy of JSON every store can keep: no U+0000 or lone surrogates. */
function storable<T>(value: T): T {
  const copy = immutable(value) as T;
  assertStorableJson(copy);
  return copy;
}
