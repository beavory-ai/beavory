import { Transport, ABORT_EVENT, HTTP_METHOD, MIME, resourceId, type RequestOptions } from "../transport.js";
import { stateStream, type StateStream } from "../sse.js";
import { SessionClient } from "./session.js";
import { RESOURCE } from "./paths.js";
import { TessarClientError, CLIENT_ERROR_CODE } from "../errors.js";
import type { Scope } from "../wire.js";
import type { AgentInfo, ToolInfo, AgentInput, Input, ExecutionOptions, ExecutionOptionsFor, GenerateResult, SignalInput, AbortOptions, SessionOptions, SessionInfo, SessionData, ScopedPageOptions, Page, AppendRecordInput, RecordData, RecordsOptions } from "../types.js";

/** What the abort route answers until the call's request reaches core and registers the execution. */
const STREAM_NOT_FOUND = "StreamNotFound";
const ABORT_RETRY_DELAY_MS = 50;
/** After this long without reaching the execution, the call gives up and closes its request. */
const ABORT_RETRY_LIMIT_MS = 30_000;

export class AgentClient {
  private readonly path: readonly string[];
  constructor(private readonly transport: Transport, readonly id: string) { this.path = [RESOURCE.AGENTS, id]; }
  info(options?: RequestOptions): Promise<AgentInfo> { return this.transport.request(HTTP_METHOD.GET, this.path, options); }
  listTools(options?: RequestOptions): Promise<readonly ToolInfo[]> { return this.transport.request(HTTP_METHOD.GET, [...this.path, RESOURCE.TOOLS], options); }
  /** Aborting `signal` aborts the execution on the server, which then answers the cancelled outcome, as core resolves it. */
  async generate<I extends AgentInput>(input: I, options?: ExecutionOptionsFor<I>): Promise<GenerateResult> {
    const { signal, ...execution }: ExecutionOptions = options ?? {};
    const { body, streamId } = executionBody(input, execution, signal);
    let responded = false;
    const call = new CallSignal(signal, () => this.abortExecution(streamId, signal!.reason, execution.scope, () => responded));
    try { return await this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.GENERATE], { signal: call.request, body }); }
    finally { responded = true; call.detach(); }
  }
  /** Aborting `signal` aborts the execution on the server; the stream then ends with its cancelled state. Leaving a `for await` loop only closes the stream. */
  async stream<I extends AgentInput>(input: I, options?: ExecutionOptionsFor<I>): Promise<StateStream> {
    const { signal, ...execution }: ExecutionOptions = options ?? {};
    const { body, streamId } = executionBody(input, execution, signal);
    let responded = false;
    // A continuation without a known stream id learns it from the response headers.
    const named = Promise.withResolvers<string | undefined>();
    const call = new CallSignal(signal, async () => this.abortExecution(streamId ?? await named.promise, signal!.reason, execution.scope, () => responded));
    try {
      const response = await this.transport.response(HTTP_METHOD.POST, [...this.path, RESOURCE.STREAM], { signal: call.request, body }, MIME.SSE);
      responded = true;
      const stream = await stateStream(response, call.request, {
        id: streamId, closed: call.detach,
        abort: (target, reason) => {
          if (target === null) throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_STATE, "The server named no stream id to abort");
          return this.abort(target, { reason, scope: execution.scope });
        },
      });
      named.resolve(stream.id ?? undefined);
      return stream;
    } catch (error) {
      named.resolve(undefined);
      call.detach();
      throw error;
    }
  }
  sendSignal(input: SignalInput, options?: RequestOptions): Promise<void> {
    return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.SIGNALS], { ...options, body: input });
  }
  /** `scope` filters the stream like `sendSignal`. */
  abort(streamId: string, options: AbortOptions & { scope?: Scope } = {}): Promise<void> {
    const { signal, reason, scope } = options;
    return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.STREAMS, streamId, RESOURCE.ABORT], { signal, body: { reason, scope } });
  }
  /** Rejects when the execution could not be aborted, so the call closes its request instead. */
  private async abortExecution(streamId: string | undefined, reason: unknown, scope: Scope | undefined, responded: () => boolean): Promise<void> {
    // shortcut: a `{ resume }` through generate without the interrupt's streamId has no stream id before its response; pass the whole interrupt record.
    if (streamId === undefined) throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_STATE, "No stream id to abort");
    const deadline = Date.now() + ABORT_RETRY_LIMIT_MS;
    while (true) {
      const late = responded() || Date.now() >= deadline;
      try { return await this.abort(streamId, { reason: typeof reason === "string" ? reason : undefined, scope }); }
      catch (error) {
        // Core waits for an admission, but the call's request may not have reached it yet: retry that 404 until the response arrives or the limit passes.
        if (late || !TessarClientError.isInstance(error) || error.remote?.code !== STREAM_NOT_FOUND) throw error;
        await new Promise(resolve => setTimeout(resolve, ABORT_RETRY_DELAY_MS));
      }
    }
  }
  /** Sessions of an Agent registered through a Controller; the server answers 404 SessionsNotSupported otherwise. */
  readonly sessions = {
    get: (id: string): SessionClient => new SessionClient(this.transport, [...this.path, RESOURCE.SESSIONS, resourceId(id)], id),
    create: async (options: SessionOptions = {}): Promise<SessionClient> => {
      const { signal, ...body } = options;
      const session = await this.transport.request<SessionInfo>(HTTP_METHOD.POST, [...this.path, RESOURCE.SESSIONS], { signal, body });
      return this.sessions.get(session.id);
    },
    list: (options: ScopedPageOptions = {}): Promise<Page<SessionData>> => {
      const { signal, ...query } = options;
      return this.transport.request(HTTP_METHOD.GET, [...this.path, RESOURCE.SESSIONS], { signal, query });
    },
  };
  readonly records = {
    append: (input: AppendRecordInput, options?: RequestOptions): Promise<RecordData> => {
      const { namespace, ...body } = input;
      return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.RECORDS, namespace], { ...options, body });
    },
    get: (namespace: string, id: string, options: RequestOptions & { scope?: Scope } = {}): Promise<RecordData> => {
      const { signal, ...query } = options;
      return this.transport.request(HTTP_METHOD.GET, [...this.path, RESOURCE.RECORDS, namespace, id], { signal, query });
    },
    list: (options: RecordsOptions): Promise<Page<RecordData>> => {
      const { namespace, signal, ...query } = options;
      return this.transport.request(HTTP_METHOD.GET, [...this.path, RESOURCE.RECORDS, namespace], { signal, query });
    },
  };
}

/**
 * The request body and the stream id known before the response: a new input with a signal gets `options.id`, so it can be
 * aborted before the server answers; a continuation runs on its target's stream.
 */
function executionBody(input: AgentInput, execution: Omit<ExecutionOptions, "signal">, signal: AbortSignal | undefined): { body: object; streamId?: string } {
  const target = executionInput(input);
  if ("input" in target) {
    const options = signal && execution.id === undefined ? { ...execution, id: crypto.randomUUID() } : execution;
    return { body: { ...target, options }, streamId: options.id };
  }
  const continuation = input as Exclude<AgentInput, Input>;
  return { body: { ...target, options: execution }, streamId: continuation.recover?.streamId ?? continuation.resume?.interrupt.streamId };
}

/**
 * Spec 6.9: aborting a call's signal aborts its execution on the server, and the request stays open for the cancelled
 * outcome. When no abort could be sent, the request closes instead and the call rejects with the signal's reason.
 */
class CallSignal {
  private readonly controller = new AbortController();
  /** The signal the request and its SSE body follow; aborted only when the execution could not be. */
  readonly request?: AbortSignal;
  constructor(private readonly signal: AbortSignal | undefined, private readonly abortExecution: () => Promise<void>) {
    if (!signal) return;
    signal.throwIfAborted();
    this.request = this.controller.signal;
    signal.addEventListener(ABORT_EVENT, this.onAbort, { once: true });
  }
  private readonly onAbort = (): void => {
    void this.abortExecution().catch(() => this.controller.abort(this.signal!.reason));
  };
  readonly detach = (): void => { this.signal?.removeEventListener(ABORT_EVENT, this.onAbort); };
}

/** Sends only the wire fields, so an outcome's whole `interrupt` can be passed back as in core. */
function executionInput(input: AgentInput): { input: AgentInput } | { resume: object } | { recover: object } {
  if (typeof input !== "object" || !("resume" in input || "recover" in input)) return { input };
  if (input.resume !== undefined && input.recover !== undefined)
    throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_CONFIGURATION, "Choose resume or recover");
  if (input.resume) {
    const { interrupt: { id, threadId }, value } = input.resume;
    return { resume: { interrupt: { id, threadId }, value } };
  }
  const { threadId, streamId } = input.recover!;
  return { recover: { threadId, streamId } };
}
