import type { z } from "zod";
import type { Agent } from "../agent.js";
import type { ExecutionRuntime } from "./runtime.js";
import { errorInfo, BeavoryError, type ErrorInfo } from "../errors.js";
import type { JsonObject, JsonValue } from "../helpers/json.js";
import type { MessageData } from "../messages/message.js";
import type { ModelAdapter, ModelRef } from "../models/contract.js";
import type { RegistryLease } from "../plugins/registry.js";
import {
  PluginStateAccess,
} from "../state/plugin-state.js";
import type { Lease } from "../state/storage-ports.js";
import type { Checkpoint, ExecutionOutput, HandlerCursor, RecordEntry, Scope, StreamLimits } from "../state/schema.js";
import type { StreamRecord } from "../trace/records.js";
import { stateTools } from "../runtime-state.js";
import { freezeSnapshot } from "../helpers/json-snapshot.js";
import type { LoopContext } from "../loop.js";
import type { Attachment } from "./delivery.js";
import type {
  SessionHookHandle,
  ThreadHookHandle,
} from "../plugins/context.js";
import { stream as streamHooks } from "../events/type.js";
import { LEASE_TTL_MS } from "../state/threads.js";
import { attempt } from "../helpers/attempt.js";

/** How often an active execution renews its lease; well inside LEASE_TTL_MS. */
export const LEASE_RENEW_INTERVAL_MS = 10_000;
/** A renew that failed while the execution still owns the thread is retried this soon. */
const LEASE_RETRY_MS = 2_000;
/** An execution that could not renew stops this long before its lease expires, so a new owner never runs beside it. */
const LEASE_MARGIN_MS = 5_000;
/** The error code of a lease another owner took or that expired. */
export const OWNERSHIP_LOST = "OwnershipLost";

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
  /** The call's outputSchema; parses the final text. */
  outputSchema?: z.ZodType;
  /** The spec of `outputSchema`, set at admission: a new execution stores it, a continuation must match the stored one. */
  output?: ExecutionOutput;
  limits?: Partial<StreamLimits>;
  disabledTools?: readonly string[];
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
  /** Stops renewing the lease; set once watchLease started. */
  stopHeartbeat?: () => void;
  ownershipError?: ErrorInfo;
  /** The position's context, kept when the Terminal checkpoint clears the position so end hooks still see it. */
  endedContext?: JsonObject | null;
  request: ExecutionRequest;
  sink: Attachment;
  registry: RegistryLease;
  lease: Lease;
  /** This process's `Date.now()` just before the lease was acquired or last renewed; its expiry counts from here. */
  leaseSentAt: number;
  cp: Checkpoint;
  stream: StreamRecord;
  records: Map<string, RecordEntry>;
  /**
   * The last stored step; no records until the execution stores some. `cp.state.messages` is built from its history, so a
   * commit finds by identity what is new.
   */
  stored: Step;
  /** The last step: `stored` itself, unless the runtime does not store every step. */
  lastStep: Step;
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
  /** Awaited hook dispatches in flight per Thread: an abort requested from one cannot wait for the execution to end. */
  hooksRunning: Map<string, number>;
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

/** What a step left: the history, and each record as it was then, serialized. */
interface Step {
  messages: readonly MessageData[];
  records: Map<string, string>;
}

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
    | "leaseSentAt"
    | "cp"
    | "stream"
    | "records"
    | "admitted"
  > & { storedMessages: readonly MessageData[] },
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
    options.registry.list("state"),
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
  const { storedMessages, ...fields } = options;
  const stored: Step = {
    messages: storedMessages,
    records: new Map([...options.records].map(([key, record]) => [key, JSON.stringify(record)])),
  };
  frame = {
    ...fields,
    stored,
    lastStep: stored,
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
    tools: stateTools(
      [...options.records.values()].flatMap((record) => (record.kind === "tool_executions" ? [record.data] : [])),
      options.stream.id,
      options.cp.state.messages,
    ),
    interrupt: interruptId
      ? ((options.records.get("interrupts:" + interruptId)
        ?.data as import("../state/schema.js").InterruptRecord) ?? null)
      : null,
  }, options.cp.id);
  return frame;
}

/**
 * Renews the execution's lease every LEASE_RENEW_INTERVAL_MS, one renew at a time. A renew that fails because another
 * owner took the thread aborts the execution with OwnershipLost at once; any other failure is retried every
 * LEASE_RETRY_MS, and the execution aborts only when no renew succeeded by LEASE_MARGIN_MS before its lease expires.
 */
export function watchLease(
  execution: ExecutionContext,
  frame: ExecutionFrame,
): void {
  if (frame.stopHeartbeat) return;
  const { backend } = execution.runtime;
  let stopped = false;
  let next: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let renewError: unknown;
  const stop = () => {
    stopped = true;
    clearTimeout(next);
    clearTimeout(deadline);
  };
  const lose = (error: unknown) => {
    stop();
    frame.ownershipError = errorInfo(error, { source: "storage", backendId: backend.id });
    frame.sink.controller.abort(OWNERSHIP_LOST);
  };
  // Counted on this process's clock from when the acquire or renew was sent, so it never runs past the stored expiry.
  const watchExpiry = () => {
    clearTimeout(deadline);
    deadline = setTimeout(
      () => lose(renewError ?? new BeavoryError(OWNERSHIP_LOST, "Lease could not be renewed before it expired")),
      frame.leaseSentAt + LEASE_TTL_MS - LEASE_MARGIN_MS - Date.now(),
    );
    deadline.unref?.();
  };
  const schedule = (delay: number) => {
    next = setTimeout(renew, delay);
    next.unref?.();
  };
  const renew = () => {
    const sentAt = Date.now();
    backend.ownership.renew(frame.lease, LEASE_TTL_MS).then(
      (lease) => {
        if (stopped) return;
        frame.lease = lease;
        frame.leaseSentAt = sentAt;
        renewError = undefined;
        watchExpiry();
        schedule(LEASE_RENEW_INTERVAL_MS);
      },
      (error: unknown) => {
        if (stopped) return;
        // An unreadable code (a throwing getter) is a transient failure: a throw here would be an unhandled rejection.
        if (attempt(() => BeavoryError.isInstance(error) && error.code === OWNERSHIP_LOST, false)) return lose(error);
        renewError = error;
        schedule(LEASE_RETRY_MS);
      },
    );
  };
  frame.stopHeartbeat = stop;
  watchExpiry();
  // Work between the acquire and watching (a resume's commit hooks, say) already used part of the interval.
  schedule(Math.max(0, frame.leaseSentAt + LEASE_RENEW_INTERVAL_MS - Date.now()));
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
