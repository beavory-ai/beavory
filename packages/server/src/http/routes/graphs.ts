import { errorInfo, type JsonObject, type JsonValue } from "@tessar/core";
import type { GraphEvent, GraphRun } from "@tessar/graph";
import { json, noContent, type EndpointRequest, type EndpointResult, type EndpointRouter } from "../endpoint.js";
import { bad, body, query, required, safeError, validateFields, GRAPH_ERROR_CODE, ROUTE_PARAM, HTTP_ERROR_MESSAGE, SCOPED_PAGE_QUERY_FIELDS } from "../protocol.js";
import { scoped } from "../access.js";
import { TessarServerError, SERVER_ERROR_CODE } from "../../errors.js";
import type { RuntimeRegistry } from "../../runtime/runtime-registry.js";
import { isDotSegment } from "../../runtime/validation.js";
import type { RuntimeContext } from "../../runtime/context.js";
import type { EventSubscription, WireEvent } from "../sse.js";

const GRAPHS_PATH = "/api/graphs";
const GRAPH_PATH = GRAPHS_PATH + "/:graphId";
const RUNS_SEGMENT = "/runs";
const RUN_PATH = GRAPH_PATH + RUNS_SEGMENT + "/:runId";
const RUN_STATUS_RUNNING = "running";
const RESUME_KEY = "resume";
const RUN_STATUSES: readonly string[] = [RUN_STATUS_RUNNING, "suspended", "completed", "failed", "cancelled"];
const GRAPH_EVENT = { STARTED: "graph.started", STEP_END: "step.end", SUSPENDED: "graph.suspended", END: "graph.end" } as const;
const OUTCOME_STATUS = { FAILED: "failed", CANCELLED: "cancelled" } as const;
const DEFAULT_ABORT_REASON = "Graph run cancelled";
const DELETED_RUN_REASON = "Graph run deleted";

/** A run this runtime is not executing: finished, suspended, or running in another process. */
function notRunningHere(run: GraphRun): never {
  throw new TessarServerError(GRAPH_ERROR_CODE.RUN_CONFLICT, run.status === RUN_STATUS_RUNNING
    ? `Run ${run.runId} is not running on this server` : `Run ${run.runId} is ${run.status}, not running`);
}
/** Checkpoints stay on the server, and errors leave it only as safe errors. */
function publicRun({ checkpoint: _checkpoint, ...run }: GraphRun) {
  return { ...run, error: safeError(run.error) };
}
/** An outcome leaves the server without its checkpoint and with a safe error. */
function wireEvent(event: GraphEvent): WireEvent {
  if (event.type !== GRAPH_EVENT.SUSPENDED && event.type !== GRAPH_EVENT.END) return event;
  const { checkpoint: _checkpoint, ...outcome } = event.outcome;
  return { ...event, outcome: { ...outcome, error: safeError(outcome.error) } };
}

type GraphRuntime = Pick<RuntimeContext, "track" | "abortGraphRun">;
type Start = (signal: AbortSignal) => AsyncIterable<GraphEvent>;

export function registerGraphs(app: EndpointRouter, runtimes: () => RuntimeRegistry, runtime: GraphRuntime) {
  const registration = (c: EndpointRequest) => required(runtimes().graphs.get(c.param(ROUTE_PARAM.GRAPH_ID)!));
  const describe = (c: EndpointRequest, graph: ReturnType<typeof registration>["graph"]) => ({
    ...graph.describe(), links: { runs: c.prefix + GRAPHS_PATH + "/" + encodeURIComponent(graph.id) + RUNS_SEGMENT },
  });
  const scopeOf = (c: EndpointRequest, requested: unknown) => {
    if (requested !== undefined) validateFields({ scope: requested });
    return scoped(c.scope, requested as Parameters<typeof scoped>[1]);
  };
  // `maxSteps` is checked by the graph, which answers GraphInvalid before the run is created or claimed.
  const runBody = async (c: EndpointRequest) => {
    const value = await body(c, ["input", "scope", "runId", "maxSteps"], false);
    if (value.input === undefined) bad(HTTP_ERROR_MESSAGE.INPUT_REQUIRED);
    // Graph.stream reads `{ resume }` as a resume; over HTTP a resume goes through the run's own route, which authorization sees.
    if (value.input && typeof value.input === "object" && Object.hasOwn(value.input, RESUME_KEY)) bad(`input cannot have a ${RESUME_KEY} key; resume a run through ${RUNS_SEGMENT}/:runId/resume`);
    const { runId } = value;
    if (runId !== undefined && (typeof runId !== "string" || !runId.trim() || isDotSegment(runId))) bad("runId must be an addressable URL segment");
    return { input: value.input as unknown, options: { scope: scopeOf(c, value.scope), runId: runId as string | undefined, maxSteps: value.maxSteps as number | undefined } };
  };
  const resumeBody = async (c: EndpointRequest) => {
    const value = await body(c, ["answers", "scope", "maxSteps"], false);
    if (!value.answers || typeof value.answers !== "object" || Array.isArray(value.answers)) bad("answers must be an object");
    // The HTTP body keys answers by interrupt id; the graph takes one { interrupt, value } per answer.
    const answers = Object.entries(value.answers).map(([id, answer]) => ({ interrupt: { id }, value: answer as JsonValue }));
    return { answers, options: { scope: scopeOf(c, value.scope), maxSteps: value.maxSteps as number | undefined } };
  };
  const readScope = (c: EndpointRequest) => scoped(c.scope, query(c, ["scope"]).scope);

  /** Calls the graph's `stream` with the registered store and `options`. */
  const streamOf = (c: EndpointRequest, input: unknown, options: object): Start => {
    const { graph, store } = registration(c);
    return signal => graph.stream(input, { ...options, store, signal }) as AsyncIterable<GraphEvent>;
  };
  /** Runs `start` in the runtime; a run becomes abortable at its `graph.started` event. */
  const track = (start: Start, onEvent: (event: GraphEvent, signal: AbortSignal) => void) =>
    runtime.track(async (signal, started) => {
      for await (const event of start(signal)) {
        if (event.type === GRAPH_EVENT.STARTED) started(event.graphId, event.runId);
        onEvent(event, signal);
      }
    });
  /**
   * Runs to the end inside the runtime, then answers with the stored run. A run that an abort or shutdown cancelled
   * answers with the abort's error, as the stream's caller sees it.
   */
  const complete = async (c: EndpointRequest, scope: ReturnType<typeof scoped>, start: Start) => {
    const { graph, store } = registration(c);
    let runId: string | undefined, cancelledBy: AbortSignal | undefined;
    await track(start, (event, signal) => {
      if (event.type === GRAPH_EVENT.STARTED) runId = event.runId;
      if (event.type === GRAPH_EVENT.END && event.outcome.status === OUTCOME_STATUS.CANCELLED && signal.aborted) cancelledBy = signal;
    });
    if (cancelledBy) throw cancelledBy.reason;
    return json(publicRun(required(await store.get(graph.id, runId!, { scope }) as GraphRun | null)));
  };
  /**
   * The run is read to its end inside the runtime even after the viewer leaves, so it finishes and is stored.
   * The first event is awaited before answering: a rejection before the run starts is an HTTP error.
   */
  const deliver = async (start: Start): Promise<EndpointResult> => {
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
        await track(start, event => {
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
        send(wireEvent({
          type: GRAPH_EVENT.END,
          outcome: { graphId, runId, status: OUTCOME_STATUS.FAILED, state, interrupts: [], checkpoint: null, error: errorInfo(error), startedAt, endedAt: new Date().toISOString() },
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
    return { events };
  };

  app.get(GRAPHS_PATH, c => { query(c, []); return json([...runtimes().graphs.values()].map(({ graph }) => describe(c, graph))); });
  app.get(GRAPH_PATH, c => { query(c, []); return json(describe(c, registration(c).graph)); });
  app.post(GRAPH_PATH + "/run", async c => {
    const { input, options } = await runBody(c);
    return complete(c, options.scope, streamOf(c, input, options));
  });
  app.post(GRAPH_PATH + "/stream", async c => {
    const { input, options } = await runBody(c);
    return deliver(streamOf(c, input, options));
  });
  app.get(GRAPH_PATH + RUNS_SEGMENT, async c => {
    const options = query(c, [...SCOPED_PAGE_QUERY_FIELDS, "status"]);
    if (options.status !== undefined && !RUN_STATUSES.includes(options.status)) bad("Invalid status");
    const { graph, store } = registration(c);
    const page = await store.list({ ...options, graphId: graph.id, scope: scoped(c.scope, options.scope) }) as { items: GraphRun[]; nextCursor: string | null };
    return json({ ...page, items: page.items.map(publicRun) });
  });
  app.get(RUN_PATH, async c => {
    const { graph, store } = registration(c);
    return json(publicRun(required(await store.get(graph.id, c.param(ROUTE_PARAM.RUN_ID)!, { scope: readScope(c) }) as GraphRun | null)));
  });
  app.get(RUN_PATH + "/steps", async c => {
    const options = query(c, SCOPED_PAGE_QUERY_FIELDS);
    const scope = scoped(c.scope, options.scope);
    const { graph, store } = registration(c);
    const runId = c.param(ROUTE_PARAM.RUN_ID)!;
    required(await store.get(graph.id, runId, { scope }));
    return json(await store.steps(graph.id, runId, { ...options, scope }));
  });
  app.post(RUN_PATH + "/resume", async c => {
    const { answers, options } = await resumeBody(c);
    return complete(c, options.scope, streamOf(c, { resume: { runId: c.param(ROUTE_PARAM.RUN_ID)!, answers } }, options));
  });
  app.post(RUN_PATH + "/resume/stream", async c => {
    const { answers, options } = await resumeBody(c);
    return deliver(streamOf(c, { resume: { runId: c.param(ROUTE_PARAM.RUN_ID)!, answers } }, options));
  });
  app.post(RUN_PATH + "/abort", async c => {
    const value = await body(c, ["reason", "scope"], false);
    if (value.reason !== undefined && typeof value.reason !== "string") bad(HTTP_ERROR_MESSAGE.REASON_MUST_BE_STRING);
    const scope = scopeOf(c, value.scope);
    const { graph, store } = registration(c);
    const runId = c.param(ROUTE_PARAM.RUN_ID)!;
    const run = required(await store.get(graph.id, runId, { scope }) as GraphRun | null);
    const reason = new TessarServerError(SERVER_ERROR_CODE.CANCELLED, value.reason ?? DEFAULT_ABORT_REASON);
    if (!await runtime.abortGraphRun(graph.id, runId, reason)) notRunningHere(run);
    return noContent();
  });
  app.delete(RUN_PATH, async c => {
    const scope = readScope(c);
    const { graph, store } = registration(c);
    const runId = c.param(ROUTE_PARAM.RUN_ID)!;
    // A run this server executes is stopped and stored first, so none of its nodes outlives the delete.
    // shortcut: a run another process executes (or a crash left running) is not stopped here; its writer fails at its
    // next step because stores reject writes to a deleted run. Upgrade when graph runs get cross-process cancellation.
    if ((required(await store.get(graph.id, runId, { scope }) as GraphRun | null)).status === RUN_STATUS_RUNNING)
      await runtime.abortGraphRun(graph.id, runId, new TessarServerError(SERVER_ERROR_CODE.CANCELLED, DELETED_RUN_REASON));
    if (!await store.delete(graph.id, runId, { scope })) required(null);
    return noContent();
  });
}
