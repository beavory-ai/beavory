import { Transport, HTTP_METHOD, MIME, isObject, resourceId, type RequestOptions } from "../transport.js";
import { stateStream, type StateStream } from "../sse.js";
import { SessionClient } from "./session.js";
import { RESOURCE } from "./paths.js";
import { RemoteCall } from "./call-signal.js";
import { BeavoryClientError, CLIENT_ERROR_CODE } from "../errors.js";
import { parseOutput, wireOptions } from "../output.js";
import type { z } from "zod";
import type { Scope } from "../wire.js";
import type { AgentTypes, UntypedAgent } from "../register.js";
import type { AgentInfo, ToolInfo, PluginInfo, ExecutionListOptions, ListedStreamData, StreamData, AgentInput, Input, CallArguments, CallOutput, ExecutionOptions, ExecutionOptionsFor, GenerateResult, SignalInput, AbortOptions, SessionOptions, SessionInfo, SessionData, ScopedPageOptions, Page, AppendRecordInput, RecordData, RecordsOptions } from "../types.js";

/** `A` is the registered Agent's types (see `Register`); JSON without a registration. */
export class AgentClient<A extends AgentTypes = UntypedAgent> {
  private readonly path: readonly string[];
  constructor(private readonly transport: Transport, readonly id: string) { this.path = [RESOURCE.AGENTS, id]; }
  info(options?: RequestOptions): Promise<AgentInfo> { return this.transport.request(HTTP_METHOD.GET, this.path, options); }
  listTools(options?: RequestOptions): Promise<readonly ToolInfo[]> { return this.transport.request(HTTP_METHOD.GET, [...this.path, RESOURCE.TOOLS], options); }
  /** Aborting `signal` aborts the execution on the server, which then answers the cancelled outcome, as core resolves it. */
  async generate<I extends AgentInput<A>, S extends z.ZodType | undefined = undefined>(input: I, ...[options]: CallArguments<ExecutionOptionsFor<I, A, S>>): Promise<GenerateResult<A, CallOutput<S>>> {
    const { signal, ...execution } = (options ?? {}) as ExecutionOptions;
    const { body } = executionBody(input as AgentInput, execution);
    const call = new RemoteCall(this.transport, this.path, signal, execution.scope);
    try {
      const result = await this.transport.request<GenerateResult>(HTTP_METHOD.POST, [...this.path, RESOURCE.GENERATE], { signal: call.request, body: { ...body, callId: call.callId } });
      if (execution.outputSchema) result.output = parseOutput(execution.outputSchema, result.status, result.output);
      return result as unknown as GenerateResult<A, CallOutput<S>>;
    }
    catch (error) { throw call.failure(error); }
    finally { call.end(); }
  }
  /** Aborting `signal` aborts the execution on the server; the stream then ends with its cancelled state. Leaving a `for await` loop only closes the stream. */
  async stream<I extends AgentInput<A>, S extends z.ZodType | undefined = undefined>(input: I, ...[options]: CallArguments<ExecutionOptionsFor<I, A, S>>): Promise<StateStream<A, CallOutput<S>>> {
    const { signal, ...execution } = (options ?? {}) as ExecutionOptions;
    const { body, streamId } = executionBody(input as AgentInput, execution);
    const call = new RemoteCall(this.transport, this.path, signal, execution.scope);
    try {
      const response = await this.transport.response(HTTP_METHOD.POST, [...this.path, RESOURCE.STREAM], { signal: call.request, body: { ...body, callId: call.callId } }, MIME.SSE);
      return await stateStream<A, CallOutput<S>>(response, call.request, {
        id: streamId, closed: () => call.end(), outputSchema: execution.outputSchema,
        abort: (target, reason) => {
          if (target === null) throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_STATE, "The server named no stream id to abort");
          return this.abort(target, { reason, scope: execution.scope });
        },
      });
    } catch (error) {
      call.end();
      throw call.failure(error);
    }
  }
  /** Executions of this Agent on every Thread, newest first; 404 SessionsNotSupported without a Controller. */
  listStreams(options: ExecutionListOptions<StreamData["status"]> = {}): Promise<Page<ListedStreamData>> {
    const { signal, ...query } = options;
    return this.transport.request(HTTP_METHOD.GET, [...this.path, RESOURCE.STREAMS], { signal, query });
  }
  sendSignal(input: SignalInput, options?: RequestOptions): Promise<void> {
    return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.SIGNALS], { ...options, body: input });
  }
  /** `scope` filters the stream like `sendSignal`. */
  abort(streamId: string, options: AbortOptions & { scope?: Scope } = {}): Promise<void> {
    const { signal, reason, scope } = options;
    return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.STREAMS, streamId, RESOURCE.ABORT], { signal, body: { reason, scope } });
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
  /** The plugins of the Agent's Controller; the server answers 404 SessionsNotSupported without one. */
  readonly plugins = {
    list: (options?: RequestOptions): Promise<readonly PluginInfo[]> => this.transport.request(HTTP_METHOD.GET, [...this.path, RESOURCE.PLUGINS], options),
    /** Puts back a plugin that `detach` took off, for every caller of the Agent. */
    attach: (id: string, options?: RequestOptions): Promise<void> =>
      this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.PLUGINS, id, RESOURCE.ATTACH], { ...options, body: {} }),
    /** Takes a plugin off, for every caller of the Agent, until `attach` or a restart of the server. */
    detach: (id: string, options?: RequestOptions): Promise<void> =>
      this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.PLUGINS, id, RESOURCE.DETACH], { ...options, body: {} }),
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

/** The request body, and the stream id where it is known before the response. */
function executionBody(input: AgentInput, execution: Omit<ExecutionOptions, "signal">): { body: object; streamId?: string } {
  const target = executionInput(input), options = wireOptions(execution), body = { ...target, options };
  if ("input" in target) return { body, streamId: options.id };
  const continuation = input as Exclude<AgentInput, Input>;
  return { body, streamId: continuation.recover?.streamId ?? continuation.resume?.interrupt.streamId };
}

/** Sends only the wire fields, so an outcome's whole `interrupt` can be passed back as in core; a recover is exactly `{ threadId, streamId }`, as in core. */
function executionInput(input: AgentInput): { input: AgentInput } | { resume: object } | { recover: object } {
  if (typeof input !== "object" || !("resume" in input || "recover" in input)) return { input };
  if ((input.resume === undefined) === (input.recover === undefined))
    throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_CONFIGURATION, "Choose resume or recover");
  if (input.resume !== undefined) {
    const resume: unknown = input.resume;
    if (!isObject(resume) || !isObject(resume.interrupt))
      throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_CONFIGURATION, "resume takes { interrupt: { id, threadId }, value }");
    const { interrupt: { id, threadId }, value } = input.resume;
    return { resume: { interrupt: { id, threadId }, value } };
  }
  const recover: unknown = input.recover;
  if (!isObject(recover) || Object.keys(recover).some(key => key !== "threadId" && key !== "streamId"))
    throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_CONFIGURATION, "recover takes only { threadId, streamId }");
  const { threadId, streamId } = input.recover!;
  return { recover: { threadId, streamId } };
}
