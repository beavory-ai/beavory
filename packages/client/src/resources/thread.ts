import { Transport, HTTP_METHOD } from "../transport.js";
import { RESOURCE } from "./paths.js";
import type { ThreadDescriptor, CheckpointData, SnapshotData, HistoryOptions, HistoryPage, ScopedPageOptions, ScopedRequestOptions, Page, CheckpointSummary, StreamData, InterruptData, ExecutionListOptions, TurnData, ModelAttemptData, ToolExecutionData } from "../types.js";

/** Every read takes `scope`, which filters the Session the Thread is read through, like `SessionClient` reads. */
export class ThreadClient {
  constructor(private readonly transport: Transport, private readonly path: readonly string[], readonly id: string) { }
  info(options?: ScopedRequestOptions): Promise<ThreadDescriptor> { return this.read([], options); }
  snapshot(options?: ScopedRequestOptions): Promise<SnapshotData> { return this.read([RESOURCE.SNAPSHOT], options); }
  getHistory(options?: HistoryOptions): Promise<HistoryPage> { return this.read([RESOURCE.HISTORY], options); }
  listCheckpoints(options?: ScopedPageOptions): Promise<Page<CheckpointSummary>> { return this.read([RESOURCE.CHECKPOINTS], options); }
  getCheckpoint(id: string, options?: ScopedRequestOptions): Promise<CheckpointData> { return this.read([RESOURCE.CHECKPOINTS, id], options); }
  getStream(id: string, options?: ScopedRequestOptions): Promise<StreamData> { return this.read([RESOURCE.STREAMS, id], options); }
  getInterrupt(id: string, options?: ScopedRequestOptions): Promise<InterruptData> { return this.read([RESOURCE.INTERRUPTS, id], options); }
  listStreams(options?: ExecutionListOptions<StreamData["status"]>): Promise<Page<StreamData>> { return this.read([RESOURCE.STREAMS], options); }
  listTurns(options?: ExecutionListOptions<TurnData["status"]>): Promise<Page<TurnData>> { return this.read([RESOURCE.TURNS], options); }
  listModelAttempts(options?: ExecutionListOptions<ModelAttemptData["status"]>): Promise<Page<ModelAttemptData>> { return this.read([RESOURCE.MODEL_ATTEMPTS], options); }
  listToolExecutions(options?: ExecutionListOptions<ToolExecutionData["status"]>): Promise<Page<ToolExecutionData>> { return this.read([RESOURCE.TOOL_EXECUTIONS], options); }
  listInterrupts(options?: ExecutionListOptions<InterruptData["status"]>): Promise<Page<InterruptData>> { return this.read([RESOURCE.INTERRUPTS], options); }
  private read<T>(segments: readonly string[], options: ScopedRequestOptions = {}): Promise<T> {
    const { signal, ...query } = options;
    return this.transport.request(HTTP_METHOD.GET, [...this.path, ...segments], { signal, query });
  }
}
