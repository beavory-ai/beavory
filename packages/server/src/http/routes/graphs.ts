import { assertStorableJson, DEFAULT_CANCEL_REASON, errorInfo, systemClock, BeavoryError, type ErrorInfo, type JsonObject, type Scope } from "@beavory/core";
import type { AgentRunUpdate, GraphAgentRecord, GraphCallOptions, GraphEvent, GraphOutcome, GraphRun, GraphRunStatus, GraphStore } from "@beavory/graph";
import { json, noContent, type EndpointRequest, type EndpointResult, type EndpointRouter } from "../endpoint.js";
import {
  bad, body, callOptions, continuationTarget, idHeaders, query, required, safeError, validateFields,
  GRAPH_ERROR_CODE, ROUTE_PARAM, HTTP_ERROR_MESSAGE, SCOPED_PAGE_QUERY_FIELDS,
} from "../protocol.js";
import { readScope, scoped } from "../access.js";
import { BeavoryServerError } from "../../errors.js";
import { graphStore, type RuntimeRegistry } from "../../runtime/runtime-registry.js";
import { isDotSegment } from "../../runtime/validation.js";
import { HttpCalls, type HttpCall } from "../../runtime/calls.js";
import { registerCallAbort } from "./calls.js";
import type { RuntimeContext } from "../../runtime/context.js";
import type { EventSubscription, WireEvent } from "../sse.js";

const GRAPHS_PATH = "/api/graphs";
const GRAPH_PATH = GRAPHS_PATH + "/:graphId";
const RUNS_SEGMENT = "/runs";
const RUN_PATH = GRAPH_PATH + RUNS_SEGMENT + "/:runId";
const RUN_STATUS = {
  RUNNING: "running", SUSPENDED: "suspended", COMPLETED: "completed", STOPPED: "stopped", FAILED: "failed", CANCELLED: "cancelled",
} as const satisfies Record<string, GraphRunStatus>;
/**
 * `GraphCallOptions` as JSON: the server passes the request's signal; a resume or recover names its run in
 * `resume.runId` or `recover.runId`. `parity.types.test.ts` checks both lists are complete.
 */
export const GRAPH_CALL_OPTION_FIELDS = ["runId", "maxSteps", "scope", "context"] as const satisfies readonly (keyof GraphCallOptions)[];
export const GRAPH_RESUME_OPTION_FIELDS = ["maxSteps", "scope", "context"] as const satisfies readonly (keyof GraphCallOptions)[];
const GRAPH_INPUTS = ["input", "resume", "recover"] as const;
/** The `status` filter of a run list; `parity.types.test.ts` checks it names every run status. */
export const RUN_STATUSES = [
  RUN_STATUS.RUNNING, RUN_STATUS.SUSPENDED, RUN_STATUS.COMPLETED, RUN_STATUS.STOPPED, RUN_STATUS.FAILED, RUN_STATUS.CANCELLED,
] as const satisfies readonly GraphRunStatus[];
const GRAPH_EVENT = { STARTED: "graph.started", NODE_AGENT: "node.agent", STEP_END: "step.end", SUSPENDED: "graph.suspended", END: "graph.end" } as const;
const OUTCOME_STATUS = { FAILED: "failed" } as const;
const DELETED_RUN_REASON = "Graph run deleted";

/** A run this runtime is not executing: ended, or running in another process. */
function notRunningHere(run: GraphRun): never {
  throw new BeavoryServerError(GRAPH_ERROR_CODE.RUN_CONFLICT, run.status === RUN_STATUS.RUNNING
    ? `Run ${run.runId} is not running on this server` : `Run ${run.runId} is ${run.status}, not running`);
}
function isConflict(error: unknown): boolean {
  return BeavoryError.isInstance(error) && error.code === GRAPH_ERROR_CODE.RUN_CONFLICT;
}
/** Its writer was lost: the run is stored as running, but its lease expired. */
const isCrashed = ({ status, leaseExpiresAt }: GraphRun): boolean =>
  status === RUN_STATUS.RUNNING && !(leaseExpiresAt && Date.parse(leaseExpiresAt) > Date.now());
/**
 * A suspended or crashed run has no writer, so it is cancelled in the store, as an Agent abort cancels a stored execution.
 * shortcut: claim and finish are two writes; a crash between them, or a store that stays down, leaves the run
 * running until its lease expires, when a recover suspends it again. Upgrade if a store gains a single-write cancel.
 */
async function cancelStored(store: GraphStore, run: GraphRun, reason: string, scope: Scope | undefined): Promise<void> {
  const { graphId, runId } = run;
  const claimed = await store.claim(graphId, runId, run.version, { scope });
  const cancel = () => store.finish(graphId, runId, claimed.version, { status: RUN_STATUS.CANCELLED, reason });
  try { await cancel(); }
  catch {
    // This request holds the claimed run's live lease, so one retry at the same version is safe unless it committed.
    const stored = await store.get(graphId, runId, { scope }).catch(() => null);
    if (stored?.status !== RUN_STATUS.CANCELLED)
      await cancel().catch(async (error: unknown) => {
        // Give the claim back, so the run can still be answered or aborted; a cancel that did commit wins by its version.
        // A crashed run stays running until this claim's lease expires.
        if (run.status === RUN_STATUS.SUSPENDED) await store.finish(graphId, runId, claimed.version, {
          status: RUN_STATUS.SUSPENDED, state: run.state!, interrupts: run.interrupts, checkpoint: run.checkpoint!,
        }).catch(() => undefined);
        throw error;
      });
  }
}
/** Checkpoints stay on the server, and errors leave it only as safe errors. */
function publicRun({ checkpoint: _checkpoint, ...run }: GraphRun) {
  return { ...run, error: safeError(run.error) };
}
/** An outcome leaves the server without its checkpoint and with a safe error. */
function wireOutcome({ checkpoint: _checkpoint, ...outcome }: GraphOutcome) {
  return { ...outcome, error: safeError(outcome.error) };
}
const withSafeError = <T extends { error: ErrorInfo | null }>(record: T): T => ({ ...record, error: safeError(record.error) });
/** An Agent run with safe errors, as the thread routes send an Agent's records. */
function publicAgent(run: GraphAgentRecord): GraphAgentRecord {
  return {
    ...run, stream: withSafeError(run.stream), turns: run.turns.map(withSafeError), modelAttempts: run.modelAttempts.map(withSafeError),
    toolExecutions: run.toolExecutions.map(withSafeError),
  };
}
const publicAgentUpdate = (update: AgentRunUpdate) => ({ ...update, records: update.records.map(entry => ({ ...entry, data: withSafeError<{ error: ErrorInfo | null }>(entry.data) })) });
function wireEvent(event: GraphEvent): WireEvent {
  if (event.type === GRAPH_EVENT.NODE_AGENT) return { ...event, agent: publicAgentUpdate(event.agent) };
  return event.type === GRAPH_EVENT.SUSPENDED || event.type === GRAPH_EVENT.END ? { ...event, outcome: wireOutcome(event.outcome) } : event;
}
/** A run id names a URL segment and a percent-encoded header. */
function runIdOf(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || isDotSegment(value) || !value.isWellFormed()) bad("runId must be an addressable URL segment");
  return value;
}
/** `{ runId, answers: [{ interrupt: { id }, value }] }`, exactly. */
function resumeTarget(value: unknown): { runId: string; answers: unknown[] } {
  const resume = continuationTarget(value, "resume", ["runId", "answers"]);
  runIdOf(resume.runId);
  if (!Array.isArray(resume.answers)) bad("resume.answers must be an array of { interrupt: { id }, value }");
  for (const answer of resume.answers)
    continuationTarget(continuationTarget(answer, "resume.answers[]", ["interrupt", "value"]).interrupt, "resume.answers[].interrupt", ["id"]);
  return resume as { runId: string; answers: unknown[] };
}
/** `{ runId }`, exactly. */
function recoverTarget(value: unknown): { runId: string } {
  const recover = continuationTarget(value, "recover", ["runId"]);
  runIdOf(recover.runId);
  return recover as { runId: string };
}

type GraphRuntime = Pick<RuntimeContext, "track" | "abortGraphRun">;
/** A run the request names before it starts: its graph, its id and how to start it. */
interface Call { graphId: string; runId: string; call: HttpCall; start: (signal: AbortSignal) => AsyncIterable<GraphEvent> }

export function registerGraphs(app: EndpointRouter, runtimes: () => RuntimeRegistry, runtime: GraphRuntime) {
  const calls = new HttpCalls();
  const registered = (c: EndpointRequest) => required(runtimes().graphs.get(c.param(ROUTE_PARAM.GRAPH_ID)!));
  const describe = (c: EndpointRequest, graph: ReturnType<typeof registered>) => ({
    ...graph.describe(), links: { runs: c.prefix + GRAPHS_PATH + "/" + encodeURIComponent(graph.id) + RUNS_SEGMENT },
  });
  const scopeOf = (c: EndpointRequest, requested: unknown) => {
    if (requested !== undefined) validateFields({ scope: requested });
    return scoped(c.scope, requested as Parameters<typeof scoped>[1]);
  };
  /**
   * `{ input | resume | recover, options }`. A new run gets a `runId` here when it has none, so it is known, and abortable, from the
   * request on. `maxSteps` is checked by the graph, which answers GraphInvalid before the run is created or claimed.
   */
  const callOf = async (c: EndpointRequest): Promise<Call> => {
    const value = await body(c, [...GRAPH_INPUTS, "options", "callId"], false);
    validateFields(value.callId === undefined ? {} : { callId: value.callId });
    if (GRAPH_INPUTS.filter(key => value[key] !== undefined).length !== 1) bad(HTTP_ERROR_MESSAGE.ONE_GRAPH_INPUT);
    const resume = value.resume === undefined ? undefined : resumeTarget(value.resume);
    const recover = value.recover === undefined ? undefined : recoverTarget(value.recover);
    const target = resume ?? recover;
    const options = callOptions(value.options, target ? GRAPH_RESUME_OPTION_FIELDS : GRAPH_CALL_OPTION_FIELDS);
    options.scope = scoped(c.scope, options.scope);
    if (!target) options.runId = options.runId === undefined ? crypto.randomUUID() : runIdOf(options.runId);
    const graph = registered(c);
    const input = resume ? { resume } : recover ? { recover } : value.input;
    const call = calls.start(graph.id, value.callId, options.scope, !!target);
    return { graphId: graph.id, runId: target?.runId ?? options.runId, call, start: signal => graph.stream(input, { ...options, context: options.context as never, signal }) as AsyncIterable<GraphEvent> };
  };
  /** Runs the call in the runtime; an abort that comes before `graph.started` waits for it. */
  const track = ({ graphId, runId, call, start }: Call, onEvent: (event: GraphEvent) => void) =>
    runtime.track(graphId, runId, async (signal, started) => {
      for await (const event of start(AbortSignal.any([signal, call.signal]))) {
        if (event.type === GRAPH_EVENT.STARTED) { started(); call.started(); }
        onEvent(event);
      }
    }).finally(call.end);
  /**
   * Runs to the end inside the runtime, then answers with the outcome, as `Graph.run` resolves it: an abort or a shutdown
   * is the `cancelled` outcome. A delete during the run cannot lose it, since the stored run is not read.
   */
  const complete = async (call: Call) => {
    let outcome: GraphOutcome | undefined;
    await track(call, event => { if (event.type === GRAPH_EVENT.SUSPENDED || event.type === GRAPH_EVENT.END) outcome = event.outcome; });
    if (!outcome) throw new Error("Graph stream ended without an outcome");
    return json(wireOutcome(outcome));
  };
  /**
   * The run is read to its end inside the runtime even after the viewer leaves, so it finishes and is stored.
   * The first event is awaited before answering: a rejection before the run starts is an HTTP error.
   */
  const deliver = async (call: Call): Promise<EndpointResult> => {
    const pending: WireEvent[] = [];
    let push: ((event: WireEvent) => void) | undefined, end: (() => void) | undefined;
    let detached = false, done = false;
    let started!: (error?: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => { started = error => error === undefined ? resolve() : reject(error); });
    let first = true;
    let run: Extract<GraphEvent, { type: "graph.started" }> | undefined, state: JsonObject = {};
    const send = (wire: WireEvent) => { if (push) push(wire); else if (!detached) pending.push(wire); };
    void (async () => {
      try {
        await track(call, event => {
          if (event.type === GRAPH_EVENT.STARTED) run = event;
          // A merged state is JSON once its unset fields are dropped, as the wire drops them.
          if (event.type === GRAPH_EVENT.STEP_END) state = event.state as JsonObject;
          if (first) { first = false; started(); }
          send(wireEvent(event));
        });
      } catch (error) {
        if (first) { first = false; return started(error); }
        // The graph reports its own failures as outcomes; this is the store's, so it is logged and ends the stream as one.
        console.error(error);
        const { graphId, runId, startedAt } = run!;
        const info = errorInfo(error);
        send(wireEvent({
          type: GRAPH_EVENT.END,
          outcome: {
            graphId, runId, status: OUTCOME_STATUS.FAILED, reason: info.code, state, interrupts: [], checkpoint: null, error: info,
            startedAt, endedAt: systemClock.now(),
          },
        }));
      } finally {
        done = true;
        if (first) started();
        end?.();
      }
    })().catch(error => started(error));
    await ready;
    const events: EventSubscription = (onEvent, onEnd) => {
      for (const event of pending.splice(0)) onEvent(event);
      if (done) { onEnd(); return () => { }; }
      push = onEvent; end = onEnd;
      return () => { push = undefined; end = undefined; detached = true; pending.length = 0; };
    };
    return { events, headers: idHeaders({ runId: call.runId }) };
  };

  app.get(GRAPHS_PATH, c => { query(c, []); return json([...runtimes().graphs.values()].map(graph => describe(c, graph))); });
  app.get(GRAPH_PATH, c => { query(c, []); return json(describe(c, registered(c))); });
  app.post(GRAPH_PATH + "/run", async c => complete(await callOf(c)));
  app.post(GRAPH_PATH + "/stream", async c => deliver(await callOf(c)));
  app.get(GRAPH_PATH + RUNS_SEGMENT, async c => {
    const options = query(c, [...SCOPED_PAGE_QUERY_FIELDS, "status"]);
    if (options.status !== undefined && !(RUN_STATUSES as readonly string[]).includes(options.status)) bad("Invalid status");
    const graph = registered(c), store = graphStore(graph);
    const page = await store.list({ ...options, graphId: graph.id, scope: scoped(c.scope, options.scope) }) as { items: GraphRun[]; nextCursor: string | null };
    return json({ ...page, items: page.items.map(publicRun) });
  });
  app.get(RUN_PATH, async c => {
    const graph = registered(c), store = graphStore(graph);
    return json(publicRun(required(await store.get(graph.id, c.param(ROUTE_PARAM.RUN_ID)!, { scope: readScope(c) }) as GraphRun | null)));
  });
  app.get(RUN_PATH + "/steps", async c => {
    const options = query(c, SCOPED_PAGE_QUERY_FIELDS);
    const scope = scoped(c.scope, options.scope);
    const graph = registered(c), store = graphStore(graph);
    const runId = c.param(ROUTE_PARAM.RUN_ID)!;
    required(await store.get(graph.id, runId, { scope }));
    return json(await store.steps(graph.id, runId, { ...options, scope }));
  });
  app.get(RUN_PATH + "/agents", async c => {
    const options = query(c, SCOPED_PAGE_QUERY_FIELDS);
    const scope = scoped(c.scope, options.scope);
    const graph = registered(c), store = graphStore(graph);
    const runId = c.param(ROUTE_PARAM.RUN_ID)!;
    required(await store.get(graph.id, runId, { scope }));
    const page = await store.agents(graph.id, runId, { ...options, scope }) as { items: GraphAgentRecord[]; nextCursor: string | null };
    return json({ ...page, items: page.items.map(publicAgent) });
  });
  app.post(RUN_PATH + "/abort", async c => {
    const value = await body(c, ["reason", "scope"], false);
    if (value.reason !== undefined && typeof value.reason !== "string") bad(HTTP_ERROR_MESSAGE.REASON_MUST_BE_STRING);
    const scope = scopeOf(c, value.scope);
    const graph = registered(c), store = graphStore(graph);
    const runId = c.param(ROUTE_PARAM.RUN_ID)!;
    const read = async () => required(await store.get(graph.id, runId, { scope }) as GraphRun | null);
    // Only a run in this scope is stopped.
    await read();
    // Nodes see the reason as an Agent's tools do: the string given, or core's default.
    const reason: string = value.reason || DEFAULT_CANCEL_REASON;
    // InvalidData before anything stops or is claimed, as for an Agent abort.
    assertStorableJson(reason);
    for (let reached = false; ;) {
      try { reached = await runtime.abortGraphRun(graph.id, runId, reason) || reached; }
      // It was reached here: its end is stored already, or another writer took it.
      catch (error) { if (!isConflict(error)) throw error; reached = true; }
      // Read again: the run may have suspended or ended meanwhile.
      const run = await read();
      if (run.status !== RUN_STATUS.SUSPENDED && !isCrashed(run)) {
        if (reached && run.status !== RUN_STATUS.RUNNING) return noContent();
        notRunningHere(run);
      }
      // Tracked, so another abort, a delete and a shutdown wait for it.
      try {
        await runtime.track(graph.id, runId, (_signal, started) => { started(); return cancelStored(store, run, reason, scope); });
        return noContent();
      } catch (error) {
        if (!isConflict(error)) throw error;
        // Another abort or a resume claimed it first.
        reached = true;
      }
    }
  });
  registerCallAbort(app, GRAPH_PATH, calls, c => registered(c).id);
  app.delete(RUN_PATH, async c => {
    const scope = readScope(c);
    const graph = registered(c), store = graphStore(graph);
    const runId = c.param(ROUTE_PARAM.RUN_ID)!;
    // A run this server executes is stopped and stored first, and one that a resume claims meanwhile after it, so none of
    // its nodes outlives the delete. A run whose end cannot be stored is deleted all the same.
    const stop = () => runtime.abortGraphRun(graph.id, runId, DELETED_RUN_REASON).catch(() => false);
    // shortcut: a run another process executes (or a crash left running) is not stopped here; its writer fails at its
    // next step because stores reject writes to a deleted run. Upgrade when graph runs get cross-process cancellation.
    required(await store.get(graph.id, runId, { scope }) as GraphRun | null);
    await stop();
    if (!await store.delete(graph.id, runId, { scope })) required(null);
    await stop();
    return noContent();
  });
}
