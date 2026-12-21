import { z } from "zod";
import { DATA_TARGET, deepFreeze, parseData, parsePayload, TessarError, type JsonObject, type JsonValue } from "@tessar/core";
import { GRAPH_ERROR_CODE, graphError, TessarGraphError, type GraphErrorCode } from "./errors.js";
import { GRAPH_EVENT, type GraphCheckpoint, type GraphEvent, type GraphInterrupt, type RunOptions, type StepEntry } from "./events.js";
import type { GraphDefinition, NodeContext } from "./graph.js";
import { interruptionKey, Suspend } from "./interruption.js";
import { checkJsonUpdate, checkUpdate, mergeStep } from "./state.js";

export const DEFAULT_MAX_STEPS = 25;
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
type Event = GraphEvent<any>;
/** On resume, the pending step's nodes: either their stored update or the resolution of an answer. */
export type Resumed = { node: string; value: unknown } | { node: string; resolve: () => unknown };

export function checkMaxSteps(options: RunOptions = {}): number {
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  if (!Number.isInteger(maxSteps) || maxSteps < 1)
    throw new TessarGraphError(GRAPH_ERROR_CODE.INVALID, "maxSteps must be a positive integer");
  return maxSteps;
}

export function checkStepLimit({ step, state }: Pick<Cursor, "step" | "state">, maxSteps: number, steps: StepEntry<any>[] = []): void {
  if (step >= maxSteps)
    graphError(GRAPH_ERROR_CODE.STEP_LIMIT, `Graph reached its step limit (${maxSteps})`, { step, state, steps });
}

export async function* execute(
  definition: GraphDefinition,
  cursor: Cursor,
  options: RunOptions = {},
  resumed?: readonly Resumed[],
): AsyncGenerator<Event, void> {
  const maxSteps = checkMaxSteps(options);
  // State is frozen once per step, so nodes and event consumers share it without copying or mutating it.
  cursor.state = deepFreeze(cursor.state);
  cursor.context = deepFreeze(cursor.context);
  const steps: StepEntry<any>[] = [];
  const failRun = (code: GraphErrorCode, message: string, details: Record<string, unknown> = {}, cause?: unknown): never => {
    throw new TessarGraphError(code, message, {
      details: { ...details, step: cursor.step, state: cursor.state, steps },
      ...(cause === undefined ? {} : { cause }),
    });
  };
  /** Rethrows a TessarError (such as InvalidData) with the run's position added to its details; anything else as it is. */
  function failWith(error: unknown): never {
    if (!TessarError.isInstance(error)) throw error;
    const Class = error.constructor as typeof TessarError;
    throw new Class(error.code, error.message, {
      details: { ...error.details, step: cursor.step, state: cursor.state, steps },
      ...(error.cause === undefined ? {} : { cause: error.cause }),
    });
  }
  let pending = resumed;
  const { signal } = options;
  while (true) {
    signal?.throwIfAborted();
    let settled: Settled[];
    if (pending) {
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
        yield { type: GRAPH_EVENT.COMPLETED, result: { status: "completed", state: cursor.state, steps } };
        return;
      }
      checkStepLimit(cursor, maxSteps, steps);
      yield { type: GRAPH_EVENT.STEP_START, step: cursor.step, nodes: [...cursor.active] };
      signal?.throwIfAborted();
      const step = yield* runStep(definition, cursor, signal);
      signal?.throwIfAborted();
      const { failure } = step;
      if (failure?.invalid) failWith(failure.error);
      if (failure) failRun(GRAPH_ERROR_CODE.NODE_FAILED, `Node ${failure.node} failed`, { node: failure.node }, failure.error);
      settled = step.settled;
      if (settled.some((entry) => entry.value instanceof Suspend)) {
        let result: ReturnType<typeof suspension>;
        try { result = suspension(definition, cursor, settled, failRun); }
        catch (error) { failWith(error); }
        yield { type: GRAPH_EVENT.SUSPENDED, result: { status: "suspended", state: cursor.state, steps, ...result } };
        return;
      }
    }
    const updates = settled.map((entry) => [entry.node, (entry.value ?? {}) as object] as const);
    try { cursor.state = deepFreeze(mergeStep(definition.reducers, cursor.state, updates)); }
    catch (error) {
      if (TessarError.isInstance(error)) failWith(error);
      failRun(GRAPH_ERROR_CODE.NODE_FAILED, "A state reducer failed", { phase: "merge" }, error);
    }
    steps.push({ index: cursor.step, nodes: [...cursor.active], updates: Object.fromEntries(updates) as Record<string, Record<string, unknown>>, state: cursor.state });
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
  let wake = () => {};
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
      signal,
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

function route(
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
      catch (error) { failRun(GRAPH_ERROR_CODE.NODE_FAILED, `Route from ${node} failed`, { node, phase: "route" }, error); }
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
