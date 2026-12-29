import { z } from "zod";
import { DATA_TARGET, DEFAULT_CANCEL_REASON, deepFreeze, errorInfo, fail, hasUnstorableText, parseData, parsePayload, systemClock, BeavoryError, type ErrorInfo, type JsonObject, type JsonValue } from "@beavory/core";
import { GRAPH_ERROR_CODE, BeavoryGraphError, type GraphErrorCode } from "./errors.js";
import {
  GRAPH_EVENT, GRAPH_OUTCOME_STATUS, GRAPH_STOP_REASON, type GraphCallOptions, type GraphCheckpoint, type GraphEventShape, type GraphInterrupt, type GraphOutcomeShape, type GraphOutcomeStatus,
} from "./events.js";
import { recordedSignal } from "./agent-runs.js";
import type { GraphDefinition, NodeContext } from "./graph.js";
import { interruptionKey, Suspend } from "./interruption.js";
import { checkJsonUpdate, checkStep, checkUpdate, mergeStep } from "./state.js";

export const DEFAULT_MAX_STEPS = 25;
/** Core's code for a cancelled execution: one whose signal aborted before it was admitted, or while it ran. */
const CANCELLED = "Cancelled";
/** Where a failure that is not a node's own happened: `details.phase`. */
const PHASE = { MERGE: "merge", ROUTE: "route" } as const;
export const CHECKPOINT_VERSION = 2;
/** Progress without a progressSchema: any JSON. */
const ANY_PROGRESS = z.unknown();

/** Progress between supersteps: everything a run needs to continue. */
export interface Cursor {
  state: Record<string, unknown>;
  context: JsonObject | null;
  step: number;
  active: string[];
  joins: Set<string>[];
}
type Settled = { node: string; value: unknown };
type StepFailure = { node: string; error: unknown; invalid: boolean };
type Event = GraphEventShape<any, any, { node: string; progress: JsonValue }, any>;
type EngineOptions = Pick<GraphCallOptions, "signal" | "maxSteps">;
/** How a run that did not fail ends. */
export type Settlement =
  | { status: typeof GRAPH_OUTCOME_STATUS.COMPLETED }
  | { status: typeof GRAPH_OUTCOME_STATUS.STOPPED; reason: string }
  | { status: typeof GRAPH_OUTCOME_STATUS.SUSPENDED; interrupts: GraphInterrupt[]; checkpoint: GraphCheckpoint };
/** On resume, the pending step's nodes: either their stored update or the resolution of an answer. */
export type Resumed = { node: string; value: unknown } | { node: string; resolve: () => unknown };
/** Where a run starts: a fresh cursor, or a checkpoint's with its pending step. */
export interface Start { cursor: Cursor; resumed?: readonly Resumed[] }

export function checkMaxSteps(options: EngineOptions = {}): number {
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  if (!Number.isInteger(maxSteps) || maxSteps < 1)
    throw new BeavoryGraphError(GRAPH_ERROR_CODE.INVALID, "maxSteps must be a positive integer");
  return maxSteps;
}


/** A signal aborted before the run starts rejects it with core's Cancelled, as the Agent does; nothing is created or claimed. */
export function checkNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) fail(CANCELLED, "Run cancelled before it started");
}

/** A cancelled run's reason, as the Agent records it, with or without a store: a nonempty string that can be stored, else core's default. */
export const cancelReasonOf = (reason: unknown): string =>
  typeof reason === "string" && reason && !hasUnstorableText(reason) ? reason : DEFAULT_CANCEL_REASON;

/** A run without a store: a generated runId, started when iteration starts. */
export async function* unstored(definition: GraphDefinition, start: Start, options: EngineOptions): AsyncGenerator<Event, void> {
  checkNotAborted(options.signal);
  yield* outcomes(definition, start, options, { runId: crypto.randomUUID(), startedAt: systemClock.now() });
}

/**
 * `graph.started`, the run's events, then one `graph.suspended` or `graph.end` with the outcome. A failure, the step
 * limit or an abort after the start is that outcome (`failed`, `stopped`, or `cancelled` when the signal aborted), never
 * a throw.
 */
export async function* outcomes(
  definition: GraphDefinition,
  { cursor, resumed }: Start,
  options: EngineOptions,
  run: { runId: string; startedAt: string },
): AsyncGenerator<Event, void> {
  const { runId, startedAt } = run;
  yield { type: GRAPH_EVENT.STARTED, graphId: definition.id, runId, startedAt };
  const ended = (status: GraphOutcomeStatus, reason: string | null, error: ErrorInfo | null = null): GraphOutcomeShape<unknown, GraphInterrupt> => ({
    graphId: definition.id, runId, status, reason, state: cursor.state, interrupts: [], checkpoint: null, error, startedAt, endedAt: systemClock.now(),
  });
  let outcome: GraphOutcomeShape<unknown, GraphInterrupt>;
  try {
    const settled = yield* execute(definition, cursor, options, resumed);
    outcome = settled.status === GRAPH_OUTCOME_STATUS.SUSPENDED
      ? { ...ended(settled.status, null), interrupts: settled.interrupts, checkpoint: settled.checkpoint, endedAt: null }
      : settled.status === GRAPH_OUTCOME_STATUS.STOPPED ? ended(settled.status, settled.reason) : ended(settled.status, null);
  } catch (error) {
    const { signal } = options;
    const info = outcomeError(error);
    outcome = signal?.aborted ? ended(GRAPH_OUTCOME_STATUS.CANCELLED, cancelReasonOf(signal.reason)) : ended(GRAPH_OUTCOME_STATUS.FAILED, info.code, info);
  }
  yield { type: outcome.status === GRAPH_OUTCOME_STATUS.SUSPENDED ? GRAPH_EVENT.SUSPENDED : GRAPH_EVENT.END, outcome };
}

/** An outcome's error: JSON, and it keeps why the run failed (`cause`). */
export function outcomeError(error: unknown): ErrorInfo {
  const info = errorInfo(error);
  const details: Record<string, unknown> = { ...info.details };
  // A thrown value whose reads throw (a revoked Proxy, a throwing getter) has no readable cause, like errorInfo's fields.
  let cause: unknown;
  try { cause = (error as { cause?: unknown } | null)?.cause; } catch { cause = undefined; }
  if (cause !== undefined) details.cause = errorInfo(cause);
  return withoutUndefined({ ...info, details: Object.keys(details).length ? details : undefined }) as ErrorInfo;
}

/**
 * Runs supersteps from `cursor`, which it updates in place, so a caller reads the last merged state after a failure.
 * Returns how the run settled; a failure or an abort is thrown.
 */
export async function* execute(
  definition: GraphDefinition,
  cursor: Cursor,
  options: EngineOptions = {},
  resumed?: readonly Resumed[],
): AsyncGenerator<Event, Settlement> {
  const maxSteps = checkMaxSteps(options);
  // State is frozen once per step, so nodes and event consumers share it without copying or mutating it.
  cursor.state = deepFreeze(cursor.state);
  cursor.context = deepFreeze(cursor.context);
  const failRun = (code: GraphErrorCode, message: string, details: Record<string, unknown> = {}, cause?: unknown): never => {
    throw new BeavoryGraphError(code, message, {
      details: { ...details, step: cursor.step },
      ...(cause === undefined ? {} : { cause }),
    });
  };
  /** Rethrows a BeavoryError (such as InvalidData) with the run's step added to its details; anything else as it is. */
  function failWith(error: unknown): never {
    if (!BeavoryError.isInstance(error)) throw error;
    const Class = error.constructor as typeof BeavoryError;
    throw new Class(error.code, error.message, {
      details: { ...error.details, step: cursor.step },
      ...(error.cause === undefined ? {} : { cause: error.cause }),
    });
  }
  let pending = resumed;
  const { signal } = options;
  // The limit stops the run as a limit stops an Agent: `stopped`, not a failure, a resumed step past it included.
  const stopped = { status: GRAPH_OUTCOME_STATUS.STOPPED, reason: GRAPH_STOP_REASON.STEP_LIMIT } as const;
  while (true) {
    signal?.throwIfAborted();
    let settled: Settled[];
    if (pending) {
      if (cursor.step >= maxSteps) return stopped;
      settled = [];
      for (const entry of pending) {
        if (!("resolve" in entry)) { settled.push(entry); continue; }
        let value: unknown;
        try { value = entry.resolve(); }
        catch (error) { failRun(GRAPH_ERROR_CODE.NODE_FAILED, `Resolving node ${entry.node} failed`, { node: entry.node }, error); }
        try { checkUpdate(value, entry.node); }
        catch (error) { failWith(error); }
        const update = toUpdate(value);
        settled.push({ node: entry.node, value: update });
        yield { type: GRAPH_EVENT.NODE_END, step: cursor.step, node: entry.node, update };
        signal?.throwIfAborted();
      }
      pending = undefined;
    } else {
      if (!cursor.active.length) {
        if (cursor.joins.some((join) => join.size)) failRun(GRAPH_ERROR_CODE.JOIN_INCOMPLETE, "A join never received all its sources");
        return { status: GRAPH_OUTCOME_STATUS.COMPLETED };
      }
      if (cursor.step >= maxSteps) return stopped;
      yield { type: GRAPH_EVENT.STEP_START, step: cursor.step, nodes: [...cursor.active] };
      signal?.throwIfAborted();
      const step = yield* runStep(definition, cursor, signal);
      signal?.throwIfAborted();
      const { failure } = step;
      if (failure?.invalid) failWith(failure.error);
      if (failure) failRun(GRAPH_ERROR_CODE.NODE_FAILED, `Node ${failure.node} failed`, { node: failure.node }, failure.error);
      settled = step.settled;
      if (settled.some((entry) => entry.value instanceof Suspend)) {
        try { return { status: GRAPH_OUTCOME_STATUS.SUSPENDED, ...suspension(definition, cursor, settled, failRun) }; }
        catch (error) { failWith(error); }
      }
    }
    const updates = settled.map((entry) => [entry.node, (entry.value ?? {}) as object] as const);
    try { cursor.state = deepFreeze(mergeStep(definition.reducers, cursor.state, updates)); }
    catch (error) {
      if (BeavoryError.isInstance(error)) failWith(error);
      failRun(GRAPH_ERROR_CODE.NODE_FAILED, "A state reducer failed", { phase: PHASE.MERGE }, error);
    }
    yield { type: GRAPH_EVENT.STEP_END, step: cursor.step, state: cursor.state };
    signal?.throwIfAborted();
    cursor.active = route(definition, cursor, cursor.active, failRun);
    cursor.step++;
  }
}

/** Runs the active nodes concurrently, yielding their events live. Results come back in definition order. */
async function* runStep(definition: GraphDefinition, cursor: Cursor, callerSignal?: AbortSignal): AsyncGenerator<Event, { settled: Settled[]; failure?: StepFailure }> {
  const controller = new AbortController();
  const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
  const snapshot = cursor.state;
  const queue: Event[] = [];
  let wake = () => { };
  const push = (event: Event) => { queue.push(event); wake(); };
  const results = new Map<string, unknown>();
  let failure: StepFailure | undefined;
  // InvalidData that ctx.progress or ctx.suspend threw: if the node lets it escape, it fails the run as it is.
  const rejected = new WeakSet<object>();
  // Suspends whose payload ctx.suspend already parsed; any other is parsed when the node returns it.
  const checked = new WeakSet<Suspend>();
  const parsed = (parse: () => JsonValue): JsonValue => {
    try { return parse(); }
    catch (error) { rejected.add(error as object); throw error; }
  };
  const tasks = cursor.active.map((node) => {
    let done = false;
    const fail = (error: unknown, invalid = false) => {
      done = true;
      results.set(node, undefined);
      failure ??= { node, error, invalid };
      controller.abort(error);
      wake();
    };
    const ctx: NodeContext<any, JsonObject | null> = {
      signal: recordedSignal(signal, (agent) => { if (!done) push({ type: GRAPH_EVENT.NODE_AGENT, step: cursor.step, node, agent }); }),
      step: cursor.step,
      context: cursor.context,
      progress: (value: unknown) => {
        if (done) return;
        const progress = parsed(() => parseData(definition.progress.get(node) ?? ANY_PROGRESS, value, DATA_TARGET.PROGRESS, { node }) as JsonValue);
        push({ type: GRAPH_EVENT.NODE_PROGRESS, step: cursor.step, node, progress });
      },
      suspend: (interruption, ...payload: unknown[]) => {
        const suspend = new Suspend(interruption, parsed(() => parsePayload(interruption.payloadSchema, payload[0], { node })));
        checked.add(suspend);
        return suspend;
      },
    };
    return Promise.resolve()
      .then(() => definition.nodes.get(node)!(snapshot, ctx))
      .then(
        (value) => {
          if (value instanceof Suspend) {
            let suspend = value;
            if (!checked.has(value))
              try { suspend = new Suspend(value.definition, parsePayload(value.definition.payloadSchema, value.payload, { node })); }
              catch (error) { return fail(error, true); }
            done = true;
            results.set(node, suspend);
            wake();
            return;
          }
          try { checkUpdate(value, node); }
          catch (error) { return fail(error, true); }
          done = true;
          const update = toUpdate(value);
          results.set(node, update);
          push({ type: GRAPH_EVENT.NODE_END, step: cursor.step, node, update });
        },
      )
      .catch((error) => fail(error, rejected.has(error)));
  });
  try {
    while (true) {
      while (queue.length) yield queue.shift()!;
      if (results.size === tasks.length) break;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  } finally {
    if (results.size < tasks.length) {
      controller.abort();
      await Promise.allSettled(tasks);
    }
  }
  return { settled: cursor.active.map((node) => ({ node, value: results.get(node) })), failure };
}

/** @internal The nodes that run after `completed`; joins in `cursor` record their sources. A recover replays it over stored steps. */
export function route(
  definition: GraphDefinition,
  cursor: Cursor,
  completed: readonly string[],
  failRun: (code: GraphErrorCode, message: string, details?: Record<string, unknown>, cause?: unknown) => never,
): string[] {
  const next = new Set<string>();
  for (const node of completed) {
    for (const edge of definition.edges) {
      if (edge.from !== node) continue;
      if (edge.kind === "plain") { edge.to.forEach((target) => next.add(target)); continue; }
      let chosen: string | readonly string[];
      try { chosen = edge.route(cursor.state); }
      catch (error) { failRun(GRAPH_ERROR_CODE.NODE_FAILED, `Route from ${node} failed`, { node, phase: PHASE.ROUTE }, error); }
      for (const target of typeof chosen === "string" ? [chosen] : chosen) {
        if (!edge.targets.includes(target))
          failRun(GRAPH_ERROR_CODE.UNKNOWN_NODE, `Route from ${node} returned an undeclared target: ${String(target)}`, { node });
        next.add(target);
      }
    }
    definition.joins.forEach((join, index) => { if (join.sources.includes(node)) cursor.joins[index]!.add(node); });
  }
  definition.joins.forEach((join, index) => {
    if (join.sources.every((source) => cursor.joins[index]!.has(source))) {
      next.add(join.to);
      cursor.joins[index]!.clear();
    }
  });
  // END is never a node name, so filtering by known nodes also drops it.
  return [...definition.nodes.keys()].filter((node) => next.has(node));
}

/** A field set to `undefined` is no write, as a stored step or a checkpoint's pending update (JSON) would replay it. */
const toUpdate = (value: unknown): Record<string, unknown> =>
  deepFreeze(Object.fromEntries(Object.entries(value ?? {}).filter(([, item]) => item !== undefined)));

function suspension(
  definition: GraphDefinition,
  cursor: Cursor,
  settled: readonly Settled[],
  failRun: (code: GraphErrorCode, message: string, details?: Record<string, unknown>) => never,
): { interrupts: GraphInterrupt[]; checkpoint: GraphCheckpoint } {
  const interrupts: GraphInterrupt[] = [];
  const updates: Record<string, JsonObject> = {};
  const finished = settled.filter((entry) => !(entry.value instanceof Suspend));
  // The finished nodes' updates are checked now, as a merge would, so an answer is never spent on a broken run; the
  // checkpoint keeps them as written (the input form), because the resumed step merges them again.
  checkStep(definition.reducers, finished.map((entry) => [entry.node, (entry.value ?? {}) as object] as const));
  for (const entry of settled) {
    if (!(entry.value instanceof Suspend)) { updates[entry.node] = (entry.value ?? {}) as JsonObject; continue; }
    const { definition: registered, payload } = entry.value;
    if (definition.interruptions.get(interruptionKey(registered.id, registered.version)) !== registered)
      failRun(GRAPH_ERROR_CODE.INVALID, `Node ${entry.node} suspended with an unregistered interruption: ${registered.id}`, { node: entry.node });
    interrupts.push({
      id: `${cursor.step}:${entry.node}`,
      node: entry.node,
      definitionId: registered.id,
      definitionVersion: registered.version,
      payload,
      responseJsonSchema: registered.responseJsonSchema,
    });
  }
  const checkpoint = withoutUndefined({
    version: CHECKPOINT_VERSION,
    graphId: definition.id,
    step: cursor.step,
    state: cursor.state,
    context: cursor.context,
    joins: cursor.joins.map((join) => [...join]),
    pending: { nodes: [...cursor.active], updates, suspended: interrupts },
  }) as GraphCheckpoint;
  checkJsonUpdate(checkpoint);
  return { interrupts, checkpoint: structuredClone(checkpoint) };
}

/** Unset fields (such as an unwritten `last`) are `undefined`, which JSON drops; anything else non-JSON still fails. */
export function withoutUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUndefined);
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, withoutUndefined(item)]));
  return value;
}
