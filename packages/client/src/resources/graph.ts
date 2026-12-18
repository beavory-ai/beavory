import { Transport, HTTP_METHOD, MIME, resourceId, type RequestOptions } from "../transport.js";
import { graphEventStream, type GraphEventStream } from "../sse.js";
import { RESOURCE } from "./paths.js";
import type { JsonValue } from "../wire.js";
import type { GraphAbortOptions, GraphInfo, GraphResumeOptions, GraphRunData, GraphRunOptions, GraphStartOptions, GraphRunsOptions, GraphStepData, Page, ScopedPageOptions } from "../types.js";

/** Answers keyed by interrupt id, as listed in a suspended run's `interrupts`. */
export type GraphAnswers = Record<string, JsonValue>;

export class GraphClient {
  private readonly path: readonly string[];
  constructor(private readonly transport: Transport, readonly id: string) { this.path = [RESOURCE.GRAPHS, id]; }
  info(options?: RequestOptions): Promise<GraphInfo> { return this.transport.request(HTTP_METHOD.GET, this.path, options); }
  /** Runs to the end or to a suspension; a failed run resolves with `status: "failed"`. */
  run(input: JsonValue, options: GraphStartOptions = {}): Promise<GraphRunData> {
    const { signal, ...rest } = options;
    return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.RUN], { signal, body: { input, ...rest } });
  }
  /** Leaving the stream does not cancel the run: read it later with `runs.get(runId).info()`. */
  async stream(input: JsonValue, options: GraphStartOptions = {}): Promise<GraphEventStream> {
    const { signal, ...rest } = options;
    const response = await this.transport.response(HTTP_METHOD.POST, [...this.path, RESOURCE.STREAM], { signal, body: { input, ...rest } }, MIME.SSE);
    return graphEventStream(response, signal);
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
  resume(answers: GraphAnswers, options: GraphResumeOptions = {}): Promise<GraphRunData> {
    const { signal, ...rest } = options;
    return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.RESUME], { signal, body: { answers, ...rest } });
  }
  async resumeStream(answers: GraphAnswers, options: GraphResumeOptions = {}): Promise<GraphEventStream> {
    const { signal, ...rest } = options;
    const response = await this.transport.response(HTTP_METHOD.POST, [...this.path, RESOURCE.RESUME, RESOURCE.STREAM], { signal, body: { answers, ...rest } }, MIME.SSE);
    return graphEventStream(response, signal);
  }
  /** Stops a run in progress on the server and resolves once it is stored as `cancelled`; 409 `GraphRunConflict` if it is not running there. */
  abort(options: GraphAbortOptions = {}): Promise<void> {
    const { signal, reason, scope } = options;
    return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.ABORT], { signal, body: { reason, scope } });
  }
  delete(options: GraphRunOptions = {}): Promise<void> {
    const { signal, ...query } = options;
    return this.transport.request(HTTP_METHOD.DELETE, this.path, { signal, query });
  }
}
