import type { z } from "zod";
import type { Agent } from "../agent.js";
import type { ExecutionRuntime } from "./runtime.js";
import { errorInfo, type ErrorInfo } from "../errors.js";
import type { JsonObject, JsonValue } from "../helpers/json.js";
import type { MessageData } from "../messages/message.js";
import type { ModelAdapter, ModelRef } from "../models/contract.js";
import type { RegistryLease } from "../plugins/registry.js";
import {
  PluginStateAccess,
  type PluginStateDefinition,
} from "../state/plugin-state.js";
import type { Lease } from "../state/storage-ports.js";
import type { Checkpoint, ExecutionOutput, HandlerCursor, RecordEntry, Scope, StreamLimits } from "../state/schema.js";
import type { StreamRecord } from "../trace/records.js";
import { stateTool } from "../runtime-state.js";
import { freezeSnapshot } from "../helpers/json-snapshot.js";
import type { LoopContext } from "../loop.js";
import type { Attachment } from "./delivery.js";
import type {
  SessionHookHandle,
  ThreadHookHandle,
} from "../plugins/context.js";
import { LEASE_RENEW_INTERVAL_MS, LEASE_TTL_MS } from "../state/lease.js";
import { stream as streamHooks } from "../events/type.js";

export const INITIAL_STREAM_CURSOR: HandlerCursor = {
  eventId: streamHooks.before,
  handlerId: "",
  nextIndex: 0,
  payload: null,
  decisions: [],
};

export type ExecutionRequest = (
  | {
    kind: "input";
    id?: string;
    threadId: string;
    input: readonly MessageData[];
    model: ModelRef;
    initialSignal?: { persist: boolean };
  }
  | {
    kind: "resume";
    threadId: string;
    interruptId: string;
    value: JsonValue;
    model?: ModelRef;
  }
  | { kind: "recover"; threadId: string; streamId: string; model?: ModelRef }
) & {
  /** The admitted context; absent on a continuation that keeps the stored one. */
  context?: JsonObject | null;
  /** The call's outputSchema, or the Agent's once admitted; parses the final text. */
  outputSchema?: z.ZodType;
  /** The spec of `outputSchema`, set at admission: a new execution stores it, a continuation must match the stored one. */
  output?: ExecutionOutput;
  limits?: Partial<StreamLimits>;
  scope?: Scope;
  signal?: AbortSignal;
  adapter?: ModelAdapter;
  modelOptions?: JsonObject;
  session?: SessionHookHandle;
  thread?: ThreadHookHandle;
};

export interface ExecutionFrame {
  signals?: ReturnType<typeof import("./signal-delivery.js").findSignalTarget>;
  activeSegmentStartedAt?: number;
  turnStartedAt?: number;
  effectLocks?: Map<string, Promise<unknown>>;
  commitQueue?: Promise<void>;
  heartbeat?: ReturnType<typeof setInterval>;
  ownershipError?: ErrorInfo;
  cancelReason?: string;
  /** Hook dispatches in flight: an abort requested from one cannot wait for the execution to end. */
  hooksRunning?: number;
  /** The position's context, kept when the Terminal checkpoint clears the position so end hooks still see it. */
  endedContext?: JsonObject | null;
  request: ExecutionRequest;
  sink: Attachment;
  registry: RegistryLease;
  lease: Lease;
  cp: Checkpoint;
  stream: StreamRecord;
  records: Map<string, RecordEntry>;
  committedRecords: Map<string, string>;
  state: PluginStateAccess;
  admitted: boolean;
  sequence: number;
}

// Per-Agent bookkeeping and callbacks shared by execution functions.
export type ExecutionContext = Omit<LoopContext, "finish"> & {
  agent: Agent<any, any, any>;
  runtime: ExecutionRuntime;
  active: Map<string, ExecutionFrame>;
  pendingModels: Map<string, ModelAdapter>;
  resumeAdmissions: Map<string, Promise<ExecutionFrame>>;
  prepareMessage(
    frame: ExecutionFrame,
    message: MessageData,
  ): Promise<MessageData>;
  finish(
    frame: ExecutionFrame,
    status: "completed" | "stopped" | "failed" | "cancelled",
    reason: string | null,
    error?: ErrorInfo | null,
  ): Promise<void>;
};

/** The stream record is always the stored one; `atCheckpointId` rewinds its execution rows to that checkpoint. */
export async function loadRecords(
  execution: ExecutionContext,
  threadId: string,
  streamId: string,
  atCheckpointId?: string,
): Promise<Map<string, RecordEntry>> {
  const records = new Map<string, RecordEntry>();
  const stream = await execution.runtime.backend.executions.get(
    "streams", streamId, { threadId },
  );
  if (stream)
    records.set("streams:" + streamId, {
      kind: "streams", id: streamId, threadId, data: structuredClone(stream),
    });
  for (const kind of [
    "turns",
    "model_attempts",
    "tool_executions",
    "interrupts",
  ] as const) {
    let cursor: string | undefined;
    do {
      const page = await execution.runtime.backend.executions.page(
        kind, threadId, {
          streamId, limit: 100, ...(cursor ? { cursor } : {}), ...(atCheckpointId ? { atCheckpointId } : {}),
        },
      );
      for (const row of page.items)
        records.set(kind + ":" + row.id, {
          kind, id: row.id, threadId, data: structuredClone(row),
        } as RecordEntry);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }
  return records;
}

export function createFrame(
  execution: ExecutionContext,
  options: Pick<
    ExecutionFrame,
    | "request"
    | "sink"
    | "registry"
    | "lease"
    | "cp"
    | "stream"
    | "records"
    | "admitted"
  >,
): ExecutionFrame {
  // Admission and recovery loaders have detached this checkpoint from storage.
  options.cp.state = freezeSnapshot(options.cp.state, true);
  if (options.request.adapter)
    execution.pendingModels.set(
      options.request.threadId,
      options.request.adapter,
    );
  else if (options.request.kind !== "input")
    options = {
      ...options,
      request: {
        ...options.request,
        adapter: execution.pendingModels.get(options.request.threadId),
      },
    };
  let frame!: ExecutionFrame;
  const state = new PluginStateAccess(
    options.registry.list<PluginStateDefinition<any>>("state"),
    { type: "thread", id: options.request.threadId },
    options.cp.state.pluginStates,
    async () => {
      await execution.commit(frame, "PluginStateCommitted");
      return frame.cp.id;
    },
    undefined,
    execution.runtime.backend.ownedState,
  );
  const timing = options.cp.execution?.timing;
  if (options.cp.execution)
    options.cp.execution.timing = {
      completedActiveMs: timing?.completedActiveMs ?? 0,
      complete: timing !== undefined && timing.complete && !timing.segmentOpen,
      segmentOpen: true,
    };
  frame = {
    ...options,
    committedRecords: new Map(
      [...options.records].map(([key, record]) => [key, JSON.stringify(record)]),
    ),
    state,
    sequence: 0,
    activeSegmentStartedAt: performance.now(),
  };
  const interruptId = options.cp.execution?.pendingInterruptId;
  options.sink.seedState({
    threadId: options.request.threadId,
    streamId: options.stream.id,
    // A continuation's viewer joins mid-execution: count the attempts made before it.
    usage: options.stream.directUsage,
    messages: options.cp.state.messages,
    status: options.stream.status,
    tools: [...options.records.values()].flatMap((record) =>
      record.kind === "tool_executions" &&
        record.data.streamId === options.stream.id
        ? [stateTool(record.data)]
        : [],
    ),
    interrupt: interruptId
      ? ((options.records.get("interrupts:" + interruptId)
        ?.data as import("../state/schema.js").InterruptRecord) ?? null)
      : null,
  });
  return frame;
}

export function watchLease(
  execution: ExecutionContext,
  frame: ExecutionFrame,
): void {
  if (frame.heartbeat) return;
  frame.heartbeat = setInterval(() => {
    void execution.runtime.backend.ownership.renew(frame.lease, LEASE_TTL_MS).then(
      (lease) => {
        frame.lease = lease;
      },
      (error) => {
        frame.ownershipError = errorInfo(error, {
          source: "storage",
          backendId: execution.runtime.backend.id,
        });
        frame.sink.controller.abort("OwnershipLost");
      },
    );
  }, LEASE_RENEW_INTERVAL_MS);
}

/** Account only observed attachment time; a crashed open segment is incomplete. */
export function sampleActiveTime(frame: ExecutionFrame, close = false): void {
  const timing = frame.cp.execution?.timing;
  if (!timing || frame.activeSegmentStartedAt === undefined) return;
  const now = performance.now();
  timing.completedActiveMs += Math.max(0, now - frame.activeSegmentStartedAt);
  timing.segmentOpen = !close;
  frame.activeSegmentStartedAt = close ? undefined : now;
}
