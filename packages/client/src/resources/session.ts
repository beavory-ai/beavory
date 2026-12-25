import type { JsonObject, ModelRef } from "../wire.js";
import { Transport, HTTP_METHOD, MIME, isObject, resourceId, type RequestOptions } from "../transport.js";
import { stateStream, type StateStream } from "../sse.js";
import { ThreadClient } from "./thread.js";
import { RESOURCE } from "./paths.js";
import { wireOptions } from "../output.js";
import { CallSignal, signalReason, withinAbortLimit } from "./call-signal.js";
import type { AgentTypes, UntypedAgent } from "../register.js";
import type { SessionInfo, Input, CallArguments, ResumeInput, RecoverInput, SessionCallOptions, SessionContinuationOptions, SessionSignalInput, ExecutionReceipt, AbortOptions, ModelInfo, State, CreateThreadOptions, ThreadDescriptor, ScopedPageOptions, ScopedRequestOptions, Page, ThreadData, ThreadTarget, ForkOptions } from "../types.js";
import { BeavoryClientError, CLIENT_ERROR_CODE } from "../errors.js";

/** `A` is the Session's Agent's registered types (see `Register`); JSON without a registration. Reads take `scope`, as core `getSession(id, { scope })` does. */
export class SessionClient<A extends AgentTypes = UntypedAgent> {
  constructor(private readonly transport: Transport, private readonly path: readonly string[], readonly id: string) { }
  info(options?: ScopedRequestOptions): Promise<SessionInfo> { return this.read([], options); }
  dispose(options?: RequestOptions): Promise<void> { return this.post(RESOURCE.DISPOSE, {}, options); }
  /** Aborting `signal`, during the call or after it, cancels this input's execution, as in core; see `call`. */
  readonly followUp = Object.assign(
    async (input: Input, ...[options]: CallArguments<SessionCallOptions<A>>): Promise<ExecutionReceipt> => {
      const { signal, ...call } = options ?? {};
      return this.call(RESOURCE.FOLLOW_UP, { input, options: wireOptions(call) }, signal);
    },
    {
      count: async (options?: ScopedRequestOptions): Promise<number> => (await this.queueInfo(options)).count,
      isEmpty: async (options?: ScopedRequestOptions): Promise<boolean> => (await this.queueInfo(options)).isEmpty,
    },
  );
  /** Pass the state's `interrupt` as is; only its `id` is sent. */
  async resume(input: ResumeInput<A>, options: SessionContinuationOptions<A> = {}): Promise<ExecutionReceipt> {
    if (!isObject(input) || !isObject(input.interrupt)) throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_CONFIGURATION, "resume takes { interrupt: { id }, value }");
    const { signal, ...call } = options;
    return this.call(RESOURCE.RESUME, { interrupt: { id: input.interrupt.id }, value: input.value, options: wireOptions(call) }, signal);
  }
  async recover(input: RecoverInput, options: SessionContinuationOptions<A> = {}): Promise<ExecutionReceipt> {
    if (!isObject(input)) throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_CONFIGURATION, "recover takes { streamId }");
    const { signal, ...call } = options;
    return this.call(RESOURCE.RECOVER, { streamId: input.streamId, options: wireOptions(call) }, signal);
  }
  sendSignal(input: SessionSignalInput, options?: RequestOptions): Promise<void> { return this.post(RESOURCE.SIGNALS, input, options); }
  abort(options: AbortOptions = {}): Promise<void> { const { reason, signal } = options; return this.post(RESOURCE.ABORT, { reason }, { signal }); }
  private queueInfo(options?: ScopedRequestOptions): Promise<{ count: number; isEmpty: boolean }> {
    return this.read([RESOURCE.QUEUE], options);
  }
  /** A GET of the Session itself, with `scope` and any page fields as the query. */
  private read<T>(segments: readonly string[], options: ScopedRequestOptions = {}): Promise<T> {
    const { signal, ...query } = options;
    return this.transport.request(HTTP_METHOD.GET, [...this.path, ...segments], { signal, query });
  }
  readonly model = {
    info: (options?: ScopedRequestOptions): Promise<ModelInfo> => this.read([RESOURCE.MODEL], options),
    list: (options?: ScopedRequestOptions): Promise<readonly ModelInfo[]> => this.read([RESOURCE.MODELS], options),
    /** A string is read against the selected model, as in core; `modelOptions` apply over its defaults. */
    switch: (model: string | ModelRef, options: RequestOptions & { modelOptions?: JsonObject } = {}): Promise<void> => {
      const { signal, modelOptions } = options;
      return this.transport.request(HTTP_METHOD.PUT, [...this.path, RESOURCE.MODEL], { signal, body: { model, modelOptions } });
    },
    setEffort: (level: string, options?: RequestOptions): Promise<void> => this.transport.request(HTTP_METHOD.PUT, [...this.path, RESOURCE.MODEL, RESOURCE.EFFORT], { ...options, body: { level } }),
  };
  readonly state = {
    get: (options?: ScopedRequestOptions): Promise<State<A>> => this.read([RESOURCE.STATE], options),
    /** A viewer: `signal` and leaving a `for await` loop only close it; its `abort()` aborts the Session. */
    stream: async (options: ScopedRequestOptions = {}): Promise<StateStream<A>> => {
      const { signal, ...query } = options;
      const response = await this.transport.response(HTTP_METHOD.GET, [...this.path, RESOURCE.STATE, RESOURCE.STREAM], { signal, query }, MIME.SSE);
      return stateStream<A>(response, signal, { id: null, abort: (_id, reason) => this.abort({ reason }) });
    },
  };
  readonly thread = {
    get: (id: string): ThreadClient => new ThreadClient(this.transport, [...this.path, RESOURCE.THREADS, resourceId(id)], id),
    create: async (options: CreateThreadOptions = {}): Promise<ThreadClient> => {
      const { signal, ...body } = options;
      const value = await this.post<ThreadDescriptor>(RESOURCE.THREADS, body, { signal });
      return this.thread.get(value.id);
    },
    list: (options?: ScopedPageOptions): Promise<Page<ThreadData>> => this.read([RESOURCE.THREADS], options),
    switch: async (id: string, options?: RequestOptions): Promise<ThreadClient> => {
      const value = await this.transport.request<ThreadDescriptor>(HTTP_METHOD.PUT, [...this.path, RESOURCE.THREAD], { ...options, body: { threadId: resourceId(id) } });
      return this.thread.get(value.id);
    },
    rename: (title: string, options: ThreadTarget): Promise<void> => this.transport.request(HTTP_METHOD.PATCH, [...this.path, RESOURCE.THREADS, options.threadId], { signal: options.signal, body: { title } }),
    fork: async (options: ForkOptions): Promise<ThreadClient> => {
      const { signal, threadId, ...body } = options;
      const value = await this.transport.request<ThreadDescriptor>(HTTP_METHOD.POST, [...this.path, RESOURCE.THREADS, threadId, RESOURCE.FORK], { signal, body });
      return this.thread.get(value.id);
    },
    delete: (options: ThreadTarget): Promise<void> => this.transport.request(HTTP_METHOD.DELETE, [...this.path, RESOURCE.THREADS, options.threadId], { signal: options.signal }),
    purge: (options: ThreadTarget): Promise<void> => this.transport.request(HTTP_METHOD.DELETE, [...this.path, RESOURCE.THREADS, options.threadId], { signal: options.signal, query: { permanent: true } }),
  };
  /**
   * Spec 6.9: aborting `signal` aborts the call's execution through the abort route with its receipt's `streamId`, so a
   * queued input is discarded and a running one cancelled, while the rest of the queue stays. Before the receipt, the
   * request stays open and the abort waits for it; without one after 30 seconds, the request closes and the call rejects
   * with the signal's reason. The call resolves with the receipt at once, as core's does, while the abort is sent and its
   * cancellation stored in the background. The signal keeps working after the call resolves, as a core call's does.
   */
  private async call(resource: string, body: object, signal: AbortSignal | undefined): Promise<ExecutionReceipt> {
    let receipt!: Promise<ExecutionReceipt>;
    const call = new CallSignal(signal, async () => {
      const { streamId } = await withinAbortLimit(receipt);
      const { reason } = signal!;
      await this.post(RESOURCE.ABORT, { reason: signalReason(reason), streamId });
    });
    receipt = this.post<ExecutionReceipt>(resource, body, { signal: call.request });
    try { return await receipt; }
    catch (error) { call.detach(); throw error; }
  }
  private post<T>(resource: string, body: unknown, options?: RequestOptions): Promise<T> {
    return this.transport.request(HTTP_METHOD.POST, [...this.path, resource], { ...options, body });
  }
}
