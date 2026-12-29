import { systemClock, BeavoryError, type JsonObject, type JsonValue } from "@beavory/core";
import { applyAgentUpdate, storedAgentRun } from "./agent-runs.js";
import { cancelReasonOf, checkNotAborted, outcomes, outcomeError, withoutUndefined, type Start } from "./engine.js";
import { GRAPH_ERROR_CODE, BeavoryGraphError } from "./errors.js";
import { GRAPH_EVENT, GRAPH_OUTCOME_STATUS, type GraphCallOptions, type GraphCheckpoint, type AgentRunEntry, type GraphEventShape, type StepEntry } from "./events.js";
import type { GraphDefinition } from "./graph.js";
import { GRAPH_RUN_LEASE_MS } from "./run-state.js";
import { checkJsonUpdate } from "./state.js";
import { GRAPH_RUN_STATUS, type CreateGraphRun, type GraphRun, type GraphRunOutcome, type GraphRunStatus, type GraphStore } from "./store.js";

type Event = GraphEventShape<any, any, { node: string; progress: JsonValue }, any>;
/** A resumed run's pending step, whose non-suspended nodes' updates its first step record keeps, and the context it runs with. */
export interface ResumedRun { pending: GraphCheckpoint["pending"]; context: JsonObject | null }

/** A running run renews its lease three times per lease, so one late renew does not lose it. */
const LEASE_RENEW_MS = GRAPH_RUN_LEASE_MS / 3;
/** A renew that failed without a conflict is retried this soon. */
const LEASE_RETRY_MS = 5_000;
/** A writer that could not renew stops this long before its lease expires, so a recover never overlaps it. */
const LEASE_MARGIN_MS = 10_000;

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
  yield* persist(store, run, definition, start, options);
}

/**
 * Stores each step and the outcome of a stored run while its events pass through. An outcome the store refuses is stored
 * and reported as a failure instead when the store accepts that. `Graph.stream` reads this to its end even after its
 * consumer stopped reading. A store write that fails is thrown, after the run is stored `failed` if the store still accepts it.
 * While it runs, the run's lease is renewed. A write that conflicts means another writer recovered the run: this one
 * is fenced, aborts its nodes, writes nothing more and throws GraphRunConflict.
 */
export async function* persist(
  store: GraphStore,
  run: GraphRun,
  definition: GraphDefinition,
  start: Start,
  options: Pick<GraphCallOptions, "signal" | "maxSteps">,
  resumed?: ResumedRun,
): AsyncGenerator<Event, void> {
  const { graphId, runId } = run;
  let version = run.version;
  let leaseExpiresAt = run.leaseExpiresAt;
  let finished = false;
  let fenced: BeavoryGraphError | undefined;
  const fence = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, fence.signal]) : fence.signal;
  const events = outcomes(definition, start, { ...options, signal }, { runId, startedAt: run.createdAt });
  // Writes run one at a time, so a renew and a step never race for one version.
  let writing: Promise<unknown> = Promise.resolve();
  /** `status` is the run's status once `action` committed. */
  const write = (action: () => Promise<GraphRun>, status: GraphRunStatus = GRAPH_RUN_STATUS.RUNNING): Promise<void> => {
    const result = writing.then(async () => {
      if (fenced) throw fenced;
      let written: GraphRun;
      try { written = await action(); }
      catch (error) {
        if (!BeavoryError.isInstance(error) || error.code !== GRAPH_ERROR_CODE.RUN_CONFLICT) written = await committed(error, status);
        // A conflict can also follow this writer's own write whose answer was lost after it committed; either way the
        // stored version is no longer this writer's, so it stops.
        else throw stop(`Run ${runId} was changed by another writer, or by a write of this one whose answer was lost; this writer stopped`, error);
      }
      ({ version, leaseExpiresAt } = written);
      watchLease();
    });
    writing = result.catch(() => { });
    return result;
  };
  /**
   * A write that failed without a conflict may still have committed. The stored run decides: the version this write
   * would have produced is adopted, an unchanged one rethrows `error`, and any other means another writer took the run,
   * which fences this one. A recover's claim also produces the next version, but only once this writer's lease expired,
   * so the next version is adopted only while this writer's lease is live by more than LEASE_MARGIN_MS. When the run
   * cannot be read, `error` is rethrown and the lease deadline still applies.
   */
  const committed = async (error: unknown, status: GraphRunStatus): Promise<GraphRun> => {
    let stored: GraphRun | null;
    try { stored = await store.get(graphId, runId); }
    catch { throw error; }
    if (!stored || (stored.version === version && stored.status === GRAPH_RUN_STATUS.RUNNING)) throw error;
    const leaseLive = !!leaseExpiresAt && Date.parse(leaseExpiresAt) - LEASE_MARGIN_MS > Date.now();
    if (stored.version === version + 1 && stored.status === status && leaseLive) return stored;
    throw stop(`Run ${runId} was changed by another writer; this writer stopped`, error);
  };
  /** Fences this writer: no more writes, its nodes' signal aborts, and the run rejects with GraphRunConflict. */
  const stop = (message: string, cause: unknown): BeavoryGraphError => {
    fenced = new BeavoryGraphError(GRAPH_ERROR_CODE.RUN_CONFLICT, message, { cause });
    stopHeartbeat();
    fence.abort(fenced);
    return fenced;
  };
  // A renew that fails without a conflict is retried sooner; a writer that cannot renew stops just before its lease
  // expires, so a recover never runs its nodes beside it. A conflict fences it at once.
  // shortcut: a process paused longer than GRAPH_RUN_LEASE_MS can be recovered while its node still runs; the node is
  // aborted and fenced at its next write, but its side effects until then can happen twice. Make nodes idempotent if that matters.
  let renewError: unknown;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  // Once the run is fenced or its end path started, nothing arms a timer again.
  const renew = () => {
    clearTimeout(retry);
    if (fenced || finished) return;
    write(() => store.renew(graphId, runId, version)).catch((error) => {
      if (fenced || finished) return;
      renewError = error;
      retry = setTimeout(renew, LEASE_RETRY_MS);
      retry.unref?.();
    });
  };
  const watchLease = () => {
    clearTimeout(deadline);
    if (!leaseExpiresAt || fenced || finished) return;
    deadline = setTimeout(() => { if (!fenced) stop(`Run ${runId} lost its lease: it could not be renewed in time; this writer stopped`, renewError); },
      Date.parse(leaseExpiresAt) - LEASE_MARGIN_MS - Date.now());
    deadline.unref?.();
  };
  // A generator dropped without return() never reaches its finally, so this keeps renewing until the process exits.
  const heartbeat = setInterval(renew, LEASE_RENEW_MS);
  heartbeat.unref?.();
  const stopHeartbeat = () => { clearInterval(heartbeat); clearTimeout(retry); clearTimeout(deadline); };
  watchLease();
  // The step being run: a resumed step starts with the stored updates of its non-suspended nodes.
  let nodes = resumed ? [...resumed.pending.nodes] : [];
  let updates: Record<string, unknown> = resumed ? { ...resumed.pending.updates } : {};
  /** The Agents that ran in this step so far. */
  let agents = new Map<string, AgentRunEntry>();
  const ranAgents = () => agents.size ? { agents: [...agents.values()].map(storedAgentRun) } : {};
  const finish = async (outcome: GraphRunOutcome): Promise<void> => {
    finished = true;
    stopHeartbeat();
    // The context a resume ran with replaces the stored one.
    if (resumed) outcome = { ...outcome, context: resumed.context };
    const save = () => write(() => store.finish(graphId, runId, version, outcome), outcome.status);
    if (outcome.status !== GRAPH_RUN_STATUS.CANCELLED) return save();
    // Once more, so a store that failed once does not turn an abort into a failure.
    await save().catch((error) => { if (fenced) throw error; return save(); });
  };
  try {
    for await (let event of events) {
      if (fenced) throw fenced;
      if (event.type === GRAPH_EVENT.STEP_START) { nodes = event.nodes; updates = {}; agents = new Map(); }
      else if (event.type === GRAPH_EVENT.NODE_AGENT) {
        const { agent } = event, run = applyAgentUpdate(agents.get(agent.streamId), event.step, event.node, agent);
        if (run) agents.set(run.id, run);
      }
      else if (event.type === GRAPH_EVENT.NODE_END) updates[event.node] = event.update;
      else if (event.type === GRAPH_EVENT.STEP_END) {
        const entry = jsonOf<StepEntry<JsonObject>>({ index: event.step, nodes, updates, state: event.state, ...ranAgents() });
        await write(() => store.step(graphId, runId, version, entry));
        agents = new Map();
      }
      else if (event.type === GRAPH_EVENT.SUSPENDED || event.type === GRAPH_EVENT.END) {
        if (event.type === GRAPH_EVENT.SUSPENDED) {
          await writing;
          // The last moment a signal counts: once the write that stores the questions starts, it does nothing, as an Agent's.
          if (options.signal?.aborted) event = {
            type: GRAPH_EVENT.END,
            outcome: { ...event.outcome, status: GRAPH_OUTCOME_STATUS.CANCELLED, reason: cancelReasonOf(options.signal.reason), interrupts: [], checkpoint: null, endedAt: systemClock.now() },
          };
        }
        const { outcome } = event;
        try {
          if (outcome.status === GRAPH_OUTCOME_STATUS.SUSPENDED) await finish({
            status: GRAPH_RUN_STATUS.SUSPENDED, state: jsonOf<JsonObject>(outcome.state), interrupts: [...outcome.interrupts], checkpoint: outcome.checkpoint!, ...ranAgents(),
          });
          else await finish(outcome.status === GRAPH_OUTCOME_STATUS.COMPLETED
            ? { status: GRAPH_RUN_STATUS.COMPLETED, state: jsonOf<JsonObject>(outcome.state), ...ranAgents() }
            // A failed outcome always has its error, a cancelled or stopped one its reason.
            : outcome.status === GRAPH_OUTCOME_STATUS.FAILED
              ? { status: outcome.status, error: outcome.error!, ...ranAgents() }
              : { status: outcome.status, reason: outcome.reason!, ...ranAgents() });
        } catch (error) {
          if (fenced || outcome.status === GRAPH_OUTCOME_STATUS.FAILED) throw error;
          // A store can refuse a large final state or checkpoint yet accept a small failure, so the run does not stay running.
          const info = outcomeError(error);
          try { await finish({ status: GRAPH_RUN_STATUS.FAILED, error: info }); }
          catch { throw error; }
          yield {
            type: GRAPH_EVENT.END,
            outcome: {
              ...outcome, status: GRAPH_OUTCOME_STATUS.FAILED, reason: info.code, interrupts: [], checkpoint: null, error: info,
              endedAt: outcome.endedAt ?? systemClock.now(),
            },
          };
          return;
        }
      }
      yield event;
    }
  } catch (error) {
    if (!finished && !fenced) {
      try { await finish({ status: GRAPH_RUN_STATUS.FAILED, error: outcomeError(error) }); }
      catch { /* the first store error is the one reported */ }
    }
    throw error;
  } finally {
    stopHeartbeat();
  }
}

/** Stored values must be JSON on every backend; unset (`undefined`) fields are dropped. */
export function jsonOf<T>(value: unknown): T {
  const json = withoutUndefined(value);
  checkJsonUpdate(json);
  return json as T;
}
