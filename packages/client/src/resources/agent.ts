import { Transport, HTTP_METHOD, MIME, resourceId, type RequestOptions } from "../transport.js";
import { stateStream, type StateStream } from "../sse.js";
import { SessionClient } from "./session.js";
import { RESOURCE } from "./paths.js";
import { TessarClientError, CLIENT_ERROR_CODE } from "../errors.js";
import type { Scope } from "../wire.js";
import type { AgentInfo, ToolInfo, AgentInput, Input, ExecutionOptions, ExecutionOptionsFor, GenerateResult, SignalInput, AbortOptions, SessionOptions, SessionInfo, SessionData, ScopedPageOptions, Page, AppendRecordInput, RecordData, RecordsOptions } from "../types.js";

const ABORT_EVENT = "abort";
/** Codes the abort route answers until the server has admitted the execution. */
const NOT_ADMITTED_CODES = new Set(["StreamNotFound", "InvalidTransition"]);
const ABORT_RETRY_DELAY_MS = 50;
const MAX_ABORT_ATTEMPTS = 100;

export class AgentClient {
  private readonly path: readonly string[];
  constructor(private readonly transport: Transport, readonly id: string) { this.path = [RESOURCE.AGENTS, id]; }
  info(options?: RequestOptions): Promise<AgentInfo> { return this.transport.request(HTTP_METHOD.GET, this.path, options); }
  listTools(options?: RequestOptions): Promise<readonly ToolInfo[]> { return this.transport.request(HTTP_METHOD.GET, [...this.path, RESOURCE.TOOLS], options); }
  /** Aborting `signal` aborts the execution on the server, then closes the request; the call rejects with the reason. */
  async generate<I extends AgentInput>(input: I, options?: ExecutionOptionsFor<I>): Promise<GenerateResult> {
    const { signal, ...execution }: ExecutionOptions = options ?? {};
    const { body, streamId } = executionBody(input, execution, signal);
    let responded = false;
    const call = new CallSignal(signal, () => this.abortExecution(streamId, signal!.reason, execution.scope, () => responded));
    try { return await this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.GENERATE], { signal: call.request, body }); }
    finally { responded = true; await call.end(); }
  }
  /** Aborting `signal` aborts the execution on the server, then closes the stream; leaving a `for await` loop only closes the stream. */
  async stream<I extends AgentInput>(input: I, options?: ExecutionOptionsFor<I>): Promise<StateStream> {
    const { signal, ...execution }: ExecutionOptions = options ?? {};
    const { body, streamId } = executionBody(input, execution, signal);
    let id = streamId, responded = false;
    const call = new CallSignal(signal, () => this.abortExecution(id, signal!.reason, execution.scope, () => responded));
    let response: Response;
    try { response = await this.transport.response(HTTP_METHOD.POST, [...this.path, RESOURCE.STREAM], { signal: call.request, body }, MIME.SSE); }
    catch (error) { await call.end(); throw error; }
    responded = true;
    const stream = await stateStream(response, call.request, {
      id: streamId, closed: call.detach, cancelling: () => call.cancelling,
      abort: (target, reason) => target === null ? Promise.resolve() : this.abort(target, { reason, scope: execution.scope }),
    }).catch(async error => { await call.end(); throw error; });
    id = stream.id ?? undefined;
    // Aborted before the response: reject once the execution is aborted and the request closed.
    if (call.cancelling) await call.end();
    return stream;
  }
  sendSignal(input: SignalInput, options?: RequestOptions): Promise<void> {
    return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.SIGNALS], { ...options, body: input });
  }
  /** `scope` filters the stream like `sendSignal`. */
  abort(streamId: string, options: AbortOptions & { scope?: Scope } = {}): Promise<void> {
    const { signal, reason, scope } = options;
    return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.STREAMS, streamId, RESOURCE.ABORT], { signal, body: { reason, scope } });
  }
  /** The server admits an execution shortly after its request arrives and answers the abort route 404/409 until then. */
  private async abortExecution(streamId: string | undefined, reason: unknown, scope: Scope | undefined, responded: () => boolean): Promise<void> {
    // shortcut: a `{ resume }` through generate without the interrupt's streamId has no stream id before its response, so only the request closes; pass the whole interrupt record.
    if (streamId === undefined) return;
    for (let attempt = 1; ; attempt++) {
      const late = responded();
      try { return await this.abort(streamId, { reason: typeof reason === "string" ? reason : undefined, scope }); }
      catch (error) {
        const code = TessarClientError.isInstance(error) ? error.remote?.code : undefined;
        if (late || attempt >= MAX_ABORT_ATTEMPTS || !NOT_ADMITTED_CODES.has(code ?? "")) throw error;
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

/** Spec 6.9: aborting a call's signal first aborts its execution, then closes its request, and the call rejects with the reason. */
class CallSignal {
  private readonly controller = new AbortController();
  /** The signal the request and its SSE body follow; aborted only after the execution is. */
  readonly request?: AbortSignal;
  /** Set once the caller's signal aborts; resolves after the execution is aborted and `request` closed. */
  cancelling?: Promise<void>;
  constructor(private readonly signal: AbortSignal | undefined, private readonly abortExecution: () => Promise<void>) {
    if (!signal) return;
    signal.throwIfAborted();
    this.request = this.controller.signal;
    signal.addEventListener(ABORT_EVENT, this.onAbort, { once: true });
  }
  private readonly onAbort = (): void => {
    // The execution may have ended or the server may refuse; the call rejects with the reason either way.
    this.cancelling = this.abortExecution().catch(() => { }).then(() => this.controller.abort(this.signal!.reason));
  };
  readonly detach = (): void => { this.signal?.removeEventListener(ABORT_EVENT, this.onAbort); };
  /** Detaches; after an abort, waits for it and throws the reason. */
  async end(): Promise<void> {
    this.detach();
    if (this.cancelling) { await this.cancelling; throw this.signal!.reason; }
  }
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
