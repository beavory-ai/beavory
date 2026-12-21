import { systemClock, type JsonObject, type JsonValue } from "@tessar/core";
import { cancelledError, checkNotAborted, outcomes, outcomeError, withoutUndefined, type Start } from "./engine.js";
import { GRAPH_EVENT, GRAPH_OUTCOME_STATUS, type GraphCallOptions, type GraphCheckpoint, type GraphEventShape } from "./events.js";
import type { GraphDefinition } from "./graph.js";
import { checkJsonUpdate } from "./state.js";
import { GRAPH_RUN_STATUS, type CreateGraphRun, type GraphRun, type GraphRunOutcome, type GraphStore } from "./store.js";

type Event = GraphEventShape<any, any, { node: string; progress: JsonValue }, any>;
/** A resumed run's pending step, whose non-suspended nodes' updates its first step record keeps, and the context it runs with. */
export interface ResumedRun { pending: GraphCheckpoint["pending"]; context: JsonObject | null }

const STOPPED_BY_CONSUMER = "Run stopped by its consumer";

/** Creates a run in the store, then runs it; everything that can be rejected was checked before. */
export async function* storedRun(
  store: GraphStore,
  create: CreateGraphRun,
  definition: GraphDefinition,
  start: Start,
  options: Pick<GraphCallOptions, "signal" | "maxSteps">,
): AsyncGenerator<Event, void> {
  checkNotAborted(options.signal);
  const run = await store.create(create);
  yield* persist(store, run, outcomes(definition, start, options, { runId: run.runId, startedAt: run.createdAt }));
}

/**
 * Stores each step and the outcome of a stored run while its events pass through. An outcome the store refuses is stored
 * and reported as a failure instead when the store accepts that. A consumer that stops reading leaves the run
 * `cancelled`. A store write that fails is thrown, after the run is stored `failed` if the store still accepts it.
 */
export async function* persist(
  store: GraphStore,
  run: GraphRun,
  events: AsyncGenerator<Event, void>,
  resumed?: ResumedRun,
): AsyncGenerator<Event, void> {
  const { graphId, runId } = run;
  let version = run.version;
  let finished = false;
  // The step being run: a resumed step starts with the stored updates of its non-suspended nodes.
  let nodes = resumed ? [...resumed.pending.nodes] : [];
  let updates: Record<string, unknown> = resumed ? { ...resumed.pending.updates } : {};
  const finish = async (outcome: GraphRunOutcome): Promise<void> => {
    finished = true;
    // The context a resume ran with replaces the stored one.
    if (resumed) outcome = { ...outcome, context: resumed.context };
    version = (await store.finish(graphId, runId, version, outcome)).version;
  };
  try {
    for await (const event of events) {
      if (event.type === GRAPH_EVENT.STEP_START) { nodes = event.nodes; updates = {}; }
      else if (event.type === GRAPH_EVENT.NODE_END) updates[event.node] = event.update;
      else if (event.type === GRAPH_EVENT.STEP_END)
        version = (await store.step(graphId, runId, version, jsonOf({ index: event.step, nodes, updates, state: event.state }))).version;
      else if (event.type === GRAPH_EVENT.SUSPENDED || event.type === GRAPH_EVENT.END) {
        const { outcome } = event;
        try {
          await finish(outcome.status === GRAPH_OUTCOME_STATUS.SUSPENDED
            ? { status: GRAPH_RUN_STATUS.SUSPENDED, state: jsonOf<JsonObject>(outcome.state), interrupts: [...outcome.interrupts], checkpoint: outcome.checkpoint! }
            : outcome.status === GRAPH_OUTCOME_STATUS.COMPLETED
              ? { status: GRAPH_RUN_STATUS.COMPLETED, state: jsonOf<JsonObject>(outcome.state) }
              // A failed or cancelled outcome always has its error.
              : { status: outcome.status, error: outcome.error! });
        } catch (error) {
          if (outcome.status === GRAPH_OUTCOME_STATUS.FAILED) throw error;
          // A store can refuse a large final state or checkpoint yet accept a small failure, so the run does not stay running.
          const info = outcomeError(error);
          try { await finish({ status: GRAPH_RUN_STATUS.FAILED, error: info }); }
          catch { throw error; }
          yield {
            type: GRAPH_EVENT.END,
            outcome: { ...outcome, status: GRAPH_OUTCOME_STATUS.FAILED, interrupts: [], checkpoint: null, error: info, endedAt: outcome.endedAt ?? systemClock.now() },
          };
          return;
        }
      }
      yield event;
    }
  } catch (error) {
    if (!finished) {
      try { await finish({ status: GRAPH_RUN_STATUS.FAILED, error: outcomeError(error) }); }
      catch { /* the first store error is the one reported */ }
    }
    throw error;
  } finally {
    if (!finished) await finish({ status: GRAPH_RUN_STATUS.CANCELLED, error: outcomeError(cancelledError(STOPPED_BY_CONSUMER)) });
  }
}

/** Stored values must be JSON on every backend; unset (`undefined`) fields are dropped. */
export function jsonOf<T>(value: unknown): T {
  const json = withoutUndefined(value);
  checkJsonUpdate(json);
  return json as T;
}
