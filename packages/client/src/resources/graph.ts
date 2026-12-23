import { Transport, HTTP_METHOD, MIME, resourceId, type RequestOptions } from "../transport.js";
import { graphEventStream, type GraphEventStream } from "../sse.js";
import { RESOURCE } from "./paths.js";
import { CallSignal, abortWhenReached } from "./call-signal.js";
import { TessarClientError, CLIENT_ERROR_CODE } from "../errors.js";
import type { Scope } from "../wire.js";
import type { GraphTypes, UntypedGraph } from "../register.js";
import type { CallArguments, GraphAbortOptions, GraphCallOptions, GraphCallOptionsFor, GraphInputFor, GraphInfo, GraphInput, GraphOutcomeData, GraphRunData, GraphRunOptions, GraphRunsOptions, GraphStepData, Page, ScopedPageOptions } from "../types.js";

/**
 * What a run's abort route answers until the call's request reaches the server's runtime: a new run is not stored yet,
 * and a recovered one is still stored `failed` or holds its old writer's expired lease. A resumed run is still stored
 * `suspended`, which the abort cancels at once.
 */
const NEW_RUN_NOT_REGISTERED = ["NotFound"] as const;
const CONTINUATION_NOT_REGISTERED = [...NEW_RUN_NOT_REGISTERED, "GraphRunConflict"] as const;
const RESUME_KEY = "resume";
const RECOVER_KEY = "recover";

/** `G` is the registered graph's types (see `Register`); JSON without a registration. */
export class GraphClient<G extends GraphTypes = UntypedGraph> {
  private readonly path: readonly string[];
  constructor(private readonly transport: Transport, readonly id: string) { this.path = [RESOURCE.GRAPHS, id]; }
  info(options?: RequestOptions): Promise<GraphInfo> { return this.transport.request(HTTP_METHOD.GET, this.path, options); }
  /**
   * Runs to the end or to a suspension and resolves with the outcome, as `Graph.run`: a failed, stopped or cancelled run
   * resolves too. Aborting `signal` aborts the run on the server, which then answers its cancelled outcome; a resume
   * whose abort cancelled the suspended run first rejects with the signal's reason, as an Agent resume does.
   */
  async run<In extends GraphInput<G>>(input: GraphInputFor<In, G>, ...[options]: CallArguments<GraphCallOptionsFor<In, G>>): Promise<GraphOutcomeData<G>> {
    const { signal, ...call } = (options ?? {}) as GraphCallOptions;
    const { body, runId, continuation, resume } = graphBody(input as GraphInput, call);
    let responded = false;
    const control = new CallSignal(signal, () => this.abortRun(runId, continuation, signal!.reason, call.scope, () => responded));
    try { return await this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.RUN], { signal: control.request, body }); }
    catch (error) { responded = true; throw resume ? await control.failure(error) : error; }
    finally { responded = true; control.detach(); }
  }
  /**
   * Streams the run's events; `runId` comes from the response header, before the first event. Aborting `signal` aborts
   * the run on the server; the stream then ends with its cancelled `graph.end`. Leaving a `for await` loop only closes
   * the stream: the run goes on, and `runs.get(runId).info()` reads it later.
   */
  async stream<In extends GraphInput<G>>(input: GraphInputFor<In, G>, ...[options]: CallArguments<GraphCallOptionsFor<In, G>>): Promise<GraphEventStream<G> & { readonly runId: string }> {
    const { signal, ...call } = (options ?? {}) as GraphCallOptions;
    const { body, runId, continuation, resume } = graphBody(input as GraphInput, call);
    let responded = false;
    const control = new CallSignal(signal, () => this.abortRun(runId, continuation, signal!.reason, call.scope, () => responded));
    try {
      const response = await this.transport.response(HTTP_METHOD.POST, [...this.path, RESOURCE.STREAM], { signal: control.request, body }, MIME.SSE);
      responded = true;
      return await graphEventStream<G>(response, control.request, { runId, closed: control.detach });
    } catch (error) {
      responded = true;
      control.detach();
      throw resume ? await control.failure(error) : error;
    }
  }
  /** Rejects when the run could not be aborted, so the call closes its request instead. */
  private async abortRun(runId: string, continuation: boolean, reason: unknown, scope: Scope | undefined, responded: () => boolean): Promise<void> {
    const run = this.runs.get(runId);
    const notYet = continuation ? CONTINUATION_NOT_REGISTERED : NEW_RUN_NOT_REGISTERED;
    return abortWhenReached(() => run.abort({ reason: typeof reason === "string" ? reason : undefined, scope }), notYet, responded);
  }
  readonly runs = {
    get: (runId: string): GraphRunClient => new GraphRunClient(this.transport, [...this.path, RESOURCE.RUNS, resourceId(runId)], runId),
    list: (options: GraphRunsOptions = {}): Promise<Page<GraphRunData>> => {
      const { signal, ...query } = options;
      return this.transport.request(HTTP_METHOD.GET, [...this.path, RESOURCE.RUNS], { signal, query });
    },
  };
}

export class GraphRunClient {
  constructor(private readonly transport: Transport, private readonly path: readonly string[], readonly id: string) { }
  info(options: GraphRunOptions = {}): Promise<GraphRunData> {
    const { signal, ...query } = options;
    return this.transport.request(HTTP_METHOD.GET, this.path, { signal, query });
  }
  steps(options: ScopedPageOptions = {}): Promise<Page<GraphStepData>> {
    const { signal, ...query } = options;
    return this.transport.request(HTTP_METHOD.GET, [...this.path, RESOURCE.STEPS], { signal, query });
  }
  /**
   * Stops a run in progress on the server, or a suspended run, and resolves once it is stored as `cancelled`, as an
   * Agent abort cancels a running or waiting execution; 409 `GraphRunConflict` for a run that ended or runs elsewhere.
   */
  abort(options: GraphAbortOptions = {}): Promise<void> {
    const { signal, reason, scope } = options;
    return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.ABORT], { signal, body: { reason, scope } });
  }
  delete(options: GraphRunOptions = {}): Promise<void> {
    const { signal, ...query } = options;
    return this.transport.request(HTTP_METHOD.DELETE, this.path, { signal, query });
  }
}

/**
 * The request body and the run id, known before the response: a new run without `options.runId` gets one, so the call
 * can abort it before the server answers and does not depend on the `tessar-run-id` header; a resume or recover names
 * its run. Answers are sent as `{ interrupt: { id }, value }`, so a run's whole interrupt can be passed back. A recover
 * is sent unchanged; as in core, it is exactly `{ runId }` with nothing beside it.
 */
function graphBody(input: GraphInput, call: Omit<GraphCallOptions, "signal">): { body: object; runId: string; continuation: boolean; resume: boolean } {
  if (input && typeof input === "object" && Object.hasOwn(input, RECOVER_KEY)) {
    const { recover } = input as Extract<GraphInput, { recover: unknown }>;
    if (Object.keys(input).length !== 1 || !recover || typeof recover !== "object" || Object.keys(recover).join() !== "runId" || typeof recover.runId !== "string")
      throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_CONFIGURATION, "recover takes only { runId }");
    return { body: { recover, options: call }, runId: recover.runId, continuation: true, resume: false };
  }
  if (Object.hasOwn(input, RESUME_KEY)) {
    const { runId, answers } = (input as Extract<GraphInput, { resume: unknown }>).resume;
    const sent = Array.isArray(answers) ? answers.map(({ interrupt: { id }, value }) => ({ interrupt: { id }, value })) : answers;
    return { body: { resume: { runId, answers: sent }, options: call }, runId, continuation: true, resume: true };
  }
  const options = { ...call, runId: call.runId ?? crypto.randomUUID() };
  return { body: { input, options }, runId: options.runId, continuation: false, resume: false };
}
