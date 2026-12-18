import { Transport, HTTP_METHOD, MIME, resourceId, type RequestOptions } from "../transport.js";
import { stateStream, type StateStream } from "../sse.js";
import { SessionClient } from "./session.js";
import { RESOURCE } from "./paths.js";
import type { Scope } from "../wire.js";
import type { AgentInfo, ToolInfo, Input, ExecutionOptions, GenerateResult, SignalInput, AbortOptions, AgentResumeInput, SessionOptions, SessionInfo, SessionData, ScopedPageOptions, Page, AppendRecordInput, RecordData, RecordsOptions } from "../types.js";

export class AgentClient {
  private readonly path: readonly string[];
  constructor(private readonly transport: Transport, readonly id: string) { this.path = [RESOURCE.AGENTS, id]; }
  info(options?: RequestOptions): Promise<AgentInfo> { return this.transport.request(HTTP_METHOD.GET, this.path, options); }
  listTools(options?: RequestOptions): Promise<readonly ToolInfo[]> { return this.transport.request(HTTP_METHOD.GET, [...this.path, RESOURCE.TOOLS], options); }
  generate(input: Input, options: ExecutionOptions = {}): Promise<GenerateResult> {
    const { signal, ...execution } = options;
    return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.GENERATE], { signal, body: { input, options: execution } });
  }
  async stream(input: Input, options: ExecutionOptions = {}): Promise<StateStream> {
    const { signal, ...execution } = options;
    const response = await this.transport.response(HTTP_METHOD.POST, [...this.path, RESOURCE.STREAM], { signal, body: { input, options: execution } }, MIME.SSE);
    return stateStream(response, signal);
  }
  async resume(input: AgentResumeInput, options?: RequestOptions): Promise<StateStream> {
    const response = await this.transport.response(HTTP_METHOD.POST, [...this.path, RESOURCE.RESUME], { ...options, body: input }, MIME.SSE);
    return stateStream(response, options?.signal);
  }
  sendSignal(input: SignalInput, options?: RequestOptions): Promise<void> {
    return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.SIGNALS], { ...options, body: input });
  }
  abort(streamId: string, options: AbortOptions = {}): Promise<void> {
    const { signal, reason } = options;
    return this.transport.request(HTTP_METHOD.POST, [...this.path, RESOURCE.STREAMS, streamId, RESOURCE.ABORT], { signal, body: { reason } });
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
