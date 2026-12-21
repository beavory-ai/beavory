import { errorInfo, type ErrorInfo, type JsonObject, type JsonValue, type Scope } from "@tessar/core";
import { withoutUndefined } from "./engine.js";
import { GRAPH_ERROR_CODE, graphError } from "./errors.js";
import { GRAPH_EVENT, type GraphCheckpoint, type GraphEvent, type RunOptions } from "./events.js";
import type { Graph, GraphAnswer } from "./graph.js";
import { checkJsonUpdate, type StateOf, type StateShape, type UpdateOf } from "./state.js";
import { GRAPH_RUN_STATUS, type GraphRun, type GraphRunOutcome, type GraphStore } from "./store.js";

export const GRAPH_RUNNER_EVENT = { STARTED: "graph.started", FAILED: "graph.failed" } as const;

export type GraphRunnerEvent<S, U = Record<string, unknown>> =
  | { type: "graph.started"; graphId: string; runId: string; startedAt: string }
  | GraphEvent<S, U>
  | { type: "graph.failed"; error: ErrorInfo };

export interface RunGraphOptions extends RunOptions {
  scope?: Scope;
  runId?: string;
}
export interface ResumeGraphOptions extends RunOptions {
  scope?: Scope;
}

const STOPPED_BY_CONSUMER = "Run stopped by its consumer";
type RunnerEvents<R extends StateShape> = AsyncGenerator<GraphRunnerEvent<StateOf<R>, UpdateOf<R>>, void>;

/** Runs a graph and stores its progress after every step. A failed run is stored and reported, not thrown. */
export async function* runGraph<R extends StateShape>(
  store: GraphStore,
  graph: Graph<R, any, any, any, any>,
  input: unknown,
  options: RunGraphOptions = {},
): RunnerEvents<R> {
  // Everything that can be rejected before the run is checked before it is created.
  const parsed = graph.parseInput(input);
  const context = graph.parseContext(options.context);
  const events = graph.streamParsed(parsed, context, options);
  const run = await store.create({ graphId: graph.id, runId: options.runId, scope: options.scope, input: withoutUndefined(input) as JsonValue, context });
  yield* persist(store, run, events, options.signal);
}

/** Resumes a stored suspended run. Everything is validated before the run is claimed, so a rejected resume changes nothing. */
export async function* resumeGraph<R extends StateShape>(
  store: GraphStore,
  graph: Graph<R, any, any, any, any>,
  runId: string,
  answers: readonly GraphAnswer[],
  options: ResumeGraphOptions = {},
): RunnerEvents<R> {
  const query = { scope: options.scope };
  const run = await store.get(graph.id, runId, query);
  if (!run) return graphError(GRAPH_ERROR_CODE.RUN_NOT_FOUND, "Run not found: " + runId);
  if (run.status !== GRAPH_RUN_STATUS.SUSPENDED || !run.checkpoint)
    graphError(GRAPH_ERROR_CODE.RUN_CONFLICT, `Run ${runId} is ${run.status}, not suspended`);
  const checkpoint = run.checkpoint as GraphCheckpoint;
  const parsed = graph.parseAnswers(checkpoint, answers);
  const context = graph.resumeContext(checkpoint, options.context);
  const events = graph.resumeParsed(checkpoint, parsed, context, options);
  const claimed = await store.claim(graph.id, runId, run.version, query);
  yield* persist(store, claimed, events, options.signal, { ...checkpoint.pending, context });
}

async function* persist<S, U>(
  store: GraphStore,
  run: GraphRun,
  events: AsyncGenerator<GraphEvent<S, U>, void>,
  signal: AbortSignal | undefined,
  resumed?: GraphCheckpoint["pending"] & { context: JsonObject | null },
): AsyncGenerator<GraphRunnerEvent<S, U>, void> {
  const { graphId, runId } = run;
  let version = run.version;
  let finished = false;
  // The step being run: a resumed step starts with the stored updates of its non-suspended nodes.
  let nodes = resumed ? [...resumed.nodes] : [];
  let updates: Record<string, unknown> = resumed ? { ...resumed.updates } : {};
  /** Stores the outcome; resolves to the error stored instead when the store refused the outcome but accepted a failure. */
  const finish = async (outcome: GraphRunOutcome): Promise<ErrorInfo | undefined> => {
    finished = true;
    // The context a resume ran with replaces the stored one.
    if (resumed) outcome = { ...outcome, context: resumed.context };
    try {
      version = (await store.finish(graphId, runId, version, outcome)).version;
      return undefined;
    } catch (error) {
      if (outcome.status === GRAPH_RUN_STATUS.FAILED) throw error;
      // A store can refuse a large final state or checkpoint yet accept a small failure, so the run does not stay running.
      const info = runError(error);
      try { version = (await store.finish(graphId, runId, version, { status: GRAPH_RUN_STATUS.FAILED, error: info })).version; }
      catch { throw error; }
      return info;
    }
  };
  try {
    yield { type: GRAPH_RUNNER_EVENT.STARTED, graphId, runId, startedAt: run.createdAt };
    for await (const event of events) {
      if (event.type === GRAPH_EVENT.STEP_START) { nodes = event.nodes; updates = {}; }
      else if (event.type === GRAPH_EVENT.NODE_END) updates[event.node] = event.update;
      else if (event.type === GRAPH_EVENT.STEP_END)
        version = (await store.step(graphId, runId, version, jsonOf({ index: event.step, nodes, updates, state: event.state }))).version;
      else if (event.type === GRAPH_EVENT.SUSPENDED || event.type === GRAPH_EVENT.COMPLETED) {
        const failure = await finish(event.type === GRAPH_EVENT.SUSPENDED
          ? { status: GRAPH_RUN_STATUS.SUSPENDED, state: jsonOf<JsonObject>(event.result.state), interrupts: event.result.interrupts, checkpoint: event.result.checkpoint }
          : { status: GRAPH_RUN_STATUS.COMPLETED, state: jsonOf<JsonObject>(event.result.state) });
        if (failure) { yield { type: GRAPH_RUNNER_EVENT.FAILED, error: failure }; return; }
      }
      yield event;
    }
  } catch (error) {
    if (finished) throw error;
    if (signal?.aborted) {
      await finish({ status: GRAPH_RUN_STATUS.CANCELLED, error: runError(signal.reason) });
      throw signal.reason;
    }
    const info = runError(error);
    await finish({ status: GRAPH_RUN_STATUS.FAILED, error: info });
    yield { type: GRAPH_RUNNER_EVENT.FAILED, error: info };
  } finally {
    if (!finished) await finish({ status: GRAPH_RUN_STATUS.CANCELLED, error: runError(new Error(STOPPED_BY_CONSUMER)) });
  }
}

/** Stored values must be JSON on every backend; unset (`undefined`) fields are dropped. */
function jsonOf<T>(value: unknown): T {
  const json = withoutUndefined(value);
  checkJsonUpdate(json);
  return json as T;
}

/** The stored error keeps why the run failed (`cause`) and drops the step log, which the step records already hold. */
function runError(error: unknown): ErrorInfo {
  const info = errorInfo(error);
  const { state: _state, steps: _steps, ...details } = info.details ?? {};
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (cause !== undefined) details.cause = errorInfo(cause);
  return withoutUndefined({ ...info, details: Object.keys(details).length ? details : undefined }) as ErrorInfo;
}
