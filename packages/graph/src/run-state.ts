import {
  assertJson, assertStorableJson, DATA_TARGET, hasUnstorableText, immutable, normalizeScope, randomIds, requireId, systemClock, BeavoryError,
  type DataTarget, type JsonObject,
} from "@beavory/core";
import { GRAPH_ERROR_CODE, graphError } from "./errors.js";
import type { AgentRunEntry, StepEntry } from "./events.js";
import {
  GRAPH_RUN_STATUS,
  type CreateGraphRun,
  type GraphRun,
  type GraphRunOutcome,
  type GraphAgentRecord,
  type GraphRunStatus,
  type GraphStepRecord,
} from "./store.js";

const RUN_ID_KIND = "run";
// Fits a 32-bit INTEGER column with room for 2^30 writes.
const MAX_INITIAL_VERSION = 2 ** 30;
const INVALID_DATA = "InvalidData";
// Fixed issues: the data itself never appears in an error.
const NOT_JSON_ISSUE = "value: expected JSON data";
const UNSTORABLE_ISSUE = "value: expected text without U+0000 or lone surrogates";
/** The statuses a claim takes: a crashed or retried run continues, a suspended one resumes. */
const CLAIMABLE: readonly GraphRunStatus[] = [GRAPH_RUN_STATUS.RUNNING, GRAPH_RUN_STATUS.SUSPENDED, GRAPH_RUN_STATUS.FAILED];
/** How long a `running` run stays its writer's after its last write; a recover may claim it after that. */
export const GRAPH_RUN_LEASE_MS = 300_000;

/*
 * Run transitions shared by every GraphStore. A store reads the current run, calls one of these
 * and writes the result atomically; each check fails with GraphRunConflict, or InvalidData for data a store
 * cannot keep, before anything changes.
 */

export function prepareGraphRun(run: CreateGraphRun): GraphRun {
  requireId(run.graphId, "graph id");
  checkStorable(run.input, DATA_TARGET.INPUT);
  if (run.context !== undefined) checkStorable(run.context, DATA_TARGET.CONTEXT);
  const runId = requireId(run.runId ?? randomIds.next(RUN_ID_KIND), "run id");
  const now = systemClock.now();
  return storable<GraphRun>({
    graphId: run.graphId, runId, scope: normalizeScope(run.scope), status: GRAPH_RUN_STATUS.RUNNING,
    // A random start keeps a writer of a deleted run from matching a replacement with the same runId.
    version: Math.floor(Math.random() * MAX_INITIAL_VERSION) + 1,
    input: run.input, context: run.context ?? null, state: null, interrupts: [], checkpoint: null, reason: null, error: null, createdAt: now, updatedAt: now,
    leaseExpiresAt: leaseFrom(now),
  });
}

/**
 * A `suspended` run, a `failed` run to retry, or a `running` run whose lease expired (or that has none), for a new
 * writer. A retried run drops the failure's reason and error.
 */
export function claimGraphRun(run: GraphRun, version: number): GraphRun {
  if (run.status === GRAPH_RUN_STATUS.RUNNING && run.leaseExpiresAt && Date.parse(run.leaseExpiresAt) > Date.parse(systemClock.now()))
    graphError(GRAPH_ERROR_CODE.RUN_CONFLICT, `Run ${run.runId} is running and its lease has not expired`,
      { status: run.status, version: run.version, leaseExpiresAt: run.leaseExpiresAt });
  expectRun(run, version, CLAIMABLE.includes(run.status) ? run.status : GRAPH_RUN_STATUS.SUSPENDED);
  return next({ ...run, status: GRAPH_RUN_STATUS.RUNNING, reason: null, error: null });
}

/** Extends a `running` run's lease. It bumps the version like every write, so it and a claim at one version never both win. */
export function renewGraphRun(run: GraphRun, version: number): GraphRun {
  expectRun(run, version, GRAPH_RUN_STATUS.RUNNING);
  return next(run);
}

export function stepGraphRun(run: GraphRun, version: number, step: StepEntry<JsonObject>): { run: GraphRun; step: GraphStepRecord; agents: GraphAgentRecord[] } {
  expectRun(run, version, GRAPH_RUN_STATUS.RUNNING);
  // Updates first: the merged state holds their values, and the update names the node.
  for (const [node, update] of Object.entries(step.updates)) checkStorable(update, DATA_TARGET.UPDATE, { node });
  checkStorable(step.state, DATA_TARGET.STATE);
  const record = storable<GraphStepRecord>({
    graphId: run.graphId, runId: run.runId, index: step.index, nodes: step.nodes, updates: step.updates as Record<string, JsonObject>,
    state: step.state, createdAt: systemClock.now(),
  });
  return { run: next({ ...run, state: step.state }), step: record, agents: agentRecords(run, step.agents) };
}

export function finishGraphRun(run: GraphRun, version: number, outcome: GraphRunOutcome): { run: GraphRun; agents: GraphAgentRecord[] } {
  return { run: finished(run, version, outcome), agents: agentRecords(run, outcome.agents) };
}

const agentRecords = ({ graphId, runId }: GraphRun, agents: readonly AgentRunEntry[] = []): GraphAgentRecord[] =>
  agents.map((agent) => storable<GraphAgentRecord>({ graphId, runId, ...agent }));

function finished(run: GraphRun, version: number, outcome: GraphRunOutcome): GraphRun {
  expectRun(run, version, GRAPH_RUN_STATUS.RUNNING);
  if (outcome.context !== undefined) checkStorable(outcome.context, DATA_TARGET.CONTEXT);
  if ("state" in outcome) checkStorable(outcome.state, DATA_TARGET.STATE);
  if (outcome.status === GRAPH_RUN_STATUS.SUSPENDED)
    for (const interrupt of outcome.interrupts) checkStorable(interrupt.payload, DATA_TARGET.PAYLOAD, { interruptId: interrupt.id });
  const context = outcome.context === undefined ? run.context : outcome.context;
  if (outcome.status === GRAPH_RUN_STATUS.SUSPENDED)
    return next({ ...run, status: outcome.status, context, state: outcome.state, interrupts: outcome.interrupts, checkpoint: outcome.checkpoint });
  if (outcome.status === GRAPH_RUN_STATUS.COMPLETED)
    return next({ ...run, status: outcome.status, context, state: outcome.state, interrupts: [], checkpoint: null });
  if (outcome.status === GRAPH_RUN_STATUS.FAILED)
    return next({ ...run, status: outcome.status, context, interrupts: [], checkpoint: null, reason: outcome.error.code, error: outcome.error });
  return next({ ...run, status: outcome.status, context, interrupts: [], checkpoint: null, reason: outcome.reason, error: null });
}

export const graphRunNotFound = (runId: string): never => graphError(GRAPH_ERROR_CODE.RUN_NOT_FOUND, "Run not found: " + runId);
export const graphRunAlreadyExists = (runId: string): never => graphError(GRAPH_ERROR_CODE.RUN_CONFLICT, "Run already exists: " + runId);
export const graphStepAlreadyExists = (runId: string, index: number): never =>
  graphError(GRAPH_ERROR_CODE.RUN_CONFLICT, `Step ${index} is already stored for run ${runId}`, { index });

function expectRun(run: GraphRun, version: number, status: GraphRunStatus): void {
  if (run.version !== version || run.status !== status)
    graphError(GRAPH_ERROR_CODE.RUN_CONFLICT, `Run ${run.runId} is ${run.status} at version ${run.version}`, { status: run.status, version: run.version });
}

/** The run after a write: a new version, and a fresh lease while it is `running`. */
function next(run: GraphRun): GraphRun {
  const now = systemClock.now();
  return storable<GraphRun>({
    ...run, version: run.version + 1, updatedAt: now, leaseExpiresAt: run.status === GRAPH_RUN_STATUS.RUNNING ? leaseFrom(now) : null,
  });
}

const leaseFrom = (now: string): string => new Date(Date.parse(now) + GRAPH_RUN_LEASE_MS).toISOString();

/** Throws InvalidData with `target` and a fixed issue for a field that is not JSON or holds U+0000 or a lone surrogate. */
function checkStorable(value: unknown, target: DataTarget, details?: Record<string, unknown>): void {
  let issue: string | null = null;
  try {
    assertJson(value);
    if (hasUnstorableText(value)) issue = UNSTORABLE_ISSUE;
  } catch (error) {
    if (!BeavoryError.isInstance(error) || error.code !== INVALID_DATA) throw error;
    issue = NOT_JSON_ISSUE;
  }
  if (issue)
    throw new BeavoryError(INVALID_DATA, `${target} does not match its schema: ${issue}`, { details: { target, issues: [issue], ...details } });
}

/** An immutable copy of JSON every store can keep, for fields without a target of their own: no U+0000 or lone surrogates. */
function storable<T>(value: T): T {
  const copy = immutable(value) as T;
  assertStorableJson(copy);
  return copy;
}
