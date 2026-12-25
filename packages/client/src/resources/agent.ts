import { Transport, HTTP_METHOD, MIME, isObject, resourceId, type RequestOptions } from "../transport.js";
import { stateStream, type StateStream } from "../sse.js";
import { SessionClient } from "./session.js";
import { RESOURCE } from "./paths.js";
import { CallSignal, abortWhenReached, signalReason } from "./call-signal.js";
import { TessarClientError, CLIENT_ERROR_CODE } from "../errors.js";
import { parseOutput, wireOptions } from "../output.js";
import type { z } from "zod";
import type { Scope } from "../wire.js";
import type { AgentTypes, UntypedAgent } from "../register.js";
import type { AgentInfo, ToolInfo, AgentInput, Input, CallArguments, CallOutput, ExecutionOptions, ExecutionOptionsFor, GenerateResult, SignalInput, AbortOptions, SessionOptions, SessionInfo, SessionData, ScopedPageOptions, Page, AppendRecordInput, RecordData, RecordsOptions } from "../types.js";

/**
 * What the abort route answers until the call's request reaches core and registers the execution: a new input is not
 * stored yet, and a recovered one is still stored as ended.
 */
const NOT_REGISTERED = ["StreamNotFound"] as const;
const RECOVER_NOT_REGISTERED = [...NOT_REGISTERED, "AlreadyTerminal"] as const;

/** `A` is the registered Agent's types (see `Register`); JSON without a registration. */
export class AgentClient<A extends AgentTypes = UntypedAgent> {
  private readonly path: readonly string[];
  constructor(private readonly transport: Transport, readonly id: string) { this.path = [RESOURCE.AGENTS, id]; }
  info(options?: RequestOptions): Promise<AgentInfo> { return this.transport.request(HTTP_METHOD.GET, this.path, options); }
  listTools(options?: RequestOptions): Promise<readonly ToolInfo[]> { return this.transport.request(HTTP_METHOD.GET, [...this.path, RESOURCE.TOOLS], options); }
  /** Aborting `signal` aborts the execution on the server, which then answers the cancelled outcome, as core resolves it. */
  async generate<I extends AgentInput<A>, S extends z.ZodType | undefined = undefined>(input: I, ...[options]: CallArguments<ExecutionOptionsFor<I, A, S>>): Promise<GenerateResult<A, CallOutput<S>>> {
    const { signal, ...execution } = (options ?? {}) as ExecutionOptions;
    const { body, streamId, resume, recover } = executionBody(input as AgentInput, execution, signal);
    let responded = false;
    const call = new CallSignal(signal, () => this.abortExecution(streamId, recover, signal!.reason, execution.scope, () => responded));
    try {
      const result = await this.transport.request<GenerateResult>(HTTP_METHOD.POST, [...this.path, RESOURCE.GENERATE], { signal: call.request, body });
      if (execution.outputSchema) result.output = parseOutput(execution.outputSchema, result.status, result.output);
      return result as unknown as GenerateResult<A, CallOutput<S>>;
    }
    catch (error) { responded = true; throw resume || recover ? await call.failure(error) : error; }
    finally { responded = true; call.detach(); }
  }
  /** Aborting `signal` aborts the execution on the server; the stream then ends with its cancelled state. Leaving a `for await` loop only closes the stream. */
  async stream<I extends AgentInput<A>, S extends z.ZodType | undefined = undefined>(input: I, ...[options]: CallArguments<ExecutionOptionsFor<I, A, S>>): Promise<StateStream<A, CallOutput<S>>> {
    const { signal, ...execution } = (options ?? {}) as ExecutionOptions;
    const { body, streamId, resume, recover } = executionBody(input as AgentInput, execution, signal);
    let responded = false;
    // A continuation without a known stream id learns it from the response headers.
    const named = Promise.withResolvers<string | undefined>();
    const call = new CallSignal(signal, async () => this.abortExecution(streamId ?? await named.promise, recover, signal!.reason, execution.scope, () => responded));
    try {
      const response = await this.transport.response(HTTP_METHOD.POST, [...this.path, RESOURCE.STREAM], { signal: call.request, body }, MIME.SSE);
      responded = true;
      const stream = await stateStream<A, CallOutput<S>>(response, call.request, {
        id: streamId, closed: call.detach, outputSchema: execution.outputSchema,
        abort: (target, reason) => {
          if (target === null) throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_STATE, "The server named no stream id to abort");
          return this.abort(target, { reason, scope: execution.scope });
        },
      });
      named.resolve(stream.id ?? undefined);
      return stream;
    } catch (error) {
      responded = true;
      named.resolve(undefined);
      call.detach();
      throw resume || recover ? await call.failure(error) : error;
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
  private async abortExecution(streamId: string | undefined, recover: boolean, reason: unknown, scope: Scope | undefined, responded: () => boolean): Promise<void> {
    // shortcut: a `{ resume }` through generate without the interrupt's streamId has no stream id before its response; pass the whole interrupt record.
    if (streamId === undefined) throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_STATE, "No stream id to abort");
    // Core waits for an admission, but the call's request may not have reached it yet.
    return abortWhenReached(() => this.abort(streamId, { reason: signalReason(reason), scope }), recover ? RECOVER_NOT_REGISTERED : NOT_REGISTERED, responded);
  }
  /** Sessions of an Agent registered through a Controller; the server answers 404 SessionsNotSupported otherwise. */
  readonly sessions = {
    get: (id: string): SessionClient<A> => new SessionClient(this.transport, [...this.path, RESOURCE.SESSIONS, resourceId(id)], id),
    create: async (options: SessionOptions = {}): Promise<SessionClient<A>> => {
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
function executionBody(input: AgentInput, execution: Omit<ExecutionOptions, "signal">, signal: AbortSignal | undefined): { body: object; streamId?: string; resume: boolean; recover: boolean } {
  const target = executionInput(input);
  const wire = wireOptions(execution);
  if ("input" in target) {
    const options = signal && wire.id === undefined ? { ...wire, id: crypto.randomUUID() } : wire;
    return { body: { ...target, options }, streamId: options.id, resume: false, recover: false };
  }
  const continuation = input as Exclude<AgentInput, Input>;
  return {
    body: { ...target, options: wire }, streamId: continuation.recover?.streamId ?? continuation.resume?.interrupt.streamId,
    resume: "resume" in target, recover: "recover" in target,
  };
}

/** Sends only the wire fields, so an outcome's whole `interrupt` can be passed back as in core; a recover is exactly `{ threadId, streamId }`, as in core. */
function executionInput(input: AgentInput): { input: AgentInput } | { resume: object } | { recover: object } {
  if (typeof input !== "object" || !("resume" in input || "recover" in input)) return { input };
  if ((input.resume === undefined) === (input.recover === undefined))
    throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_CONFIGURATION, "Choose resume or recover");
  if (input.resume !== undefined) {
    const resume: unknown = input.resume;
    if (!isObject(resume) || !isObject(resume.interrupt))
      throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_CONFIGURATION, "resume takes { interrupt: { id, threadId }, value }");
    const { interrupt: { id, threadId }, value } = input.resume;
    return { resume: { interrupt: { id, threadId }, value } };
  }
  const recover: unknown = input.recover;
  if (!isObject(recover) || Object.keys(recover).some(key => key !== "threadId" && key !== "streamId"))
    throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_CONFIGURATION, "recover takes only { threadId, streamId }");
  const { threadId, streamId } = input.recover!;
  return { recover: { threadId, streamId } };
}
