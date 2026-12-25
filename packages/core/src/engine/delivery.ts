import { notifyObserver } from "../events/observer.js";
import {
  checkpoint as checkpointHooks,
  stream as streamHooks,
  stateChanged,
  type StreamOutcome,
} from "../events/type.js";
import { StateView, type RuntimeState } from "../runtime-state.js";
import { fail, errorInfo, type ErrorInfo } from "../errors.js";
import { systemClock, type IdGenerator } from "../helpers/json.js";
import { cancelReasonOf } from "./abort.js";
import {
  EventEnvelope,
  type AnyEvent,
  type EventContext,
  type PayloadOf,
  type StreamEvent,
} from "../events/definition.js";

const MAX_BUFFERED_EVENTS = 512;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const encoder = new TextEncoder();

export interface Stream<Event = StreamEvent> extends AsyncIterable<Event> {
  readonly id: string | null;
  readonly threadId: string;
  readonly handleId: string;
  abort(reason?: string): void;
}
export type DeliveryTarget =
  | { kind: "iterator" }
  | {
    kind: "observer";
    observe: (event: StreamEvent) => void;
    admitted?: (receipt: { streamId: string; threadId: string }) => void;
    rejected?: (error: ErrorInfo) => void;
    closed?: () => void;
    /** True when the owner reports a failed admission itself, as a cancellation that won before admission. */
    withdrawn?: () => boolean;
  };
export interface Attachment {
  stream: Stream;
  controller: AbortController;
  /** Set when the caller cancelled through the handle or its `signal`, not when the runtime aborted. */
  readonly cancelReason: string | undefined;
  /** The payload of the last `stream.end` or `stream.suspended` (without `checkpointId`). */
  readonly outcome: StreamOutcome | undefined;
  setId(id: string): void;
  /** Keeps the reason of an abort accepted before it can reach this execution: the first reason is recorded. */
  keepReason(reason: string): void;
  /** `checkpointId` is the last stored checkpoint before the first event. */
  seedState(state: Partial<RuntimeState>, checkpointId?: string): void;
  emit<N extends AnyEvent>(
    definition: N,
    payload: PayloadOf<N>,
    context: EventContext,
    /** Builds what `state.changed` handlers receive when that is more than `context`. */
    handlerContext?: () => EventContext,
  ): void;
  close(): void;
  admitted(): void;
  /** Called when admission fails, before any `stream.error` hook runs. */
  admissionFailed(): void;
  rejected(error: ErrorInfo): void;
  /** Whether the target reports this execution's failed admission itself, so no stream.error is sent. */
  withdrawn(): boolean;
}
export function createDelivery(
  threadId: string,
  ids: IdGenerator,
  target: DeliveryTarget,
  external?: AbortSignal,
  diagnostics: (error: ErrorInfo, context?: EventContext) => void = () => { },
  limits = { maxEvents: MAX_BUFFERED_EVENTS, maxBytes: MAX_BUFFERED_BYTES },
  initialId?: string,
  changed: (state: RuntimeState, context: () => EventContext) => void = () => { },
  failed: (
    event: EventEnvelope<
      PayloadOf<typeof streamHooks.error>,
      typeof streamHooks.error
    >,
  ) => void = () => { },
): Attachment {
  const view = new StateView();
  const controller = new AbortController(),
    handleId = ids.next("handle");
  let id: string | null = initialId ?? null,
    closed = false,
    consumerEnded = false,
    iterated = false,
    bytes = 0,
    lastCheckpoint: string | null = null;
  const queue: { event: StreamEvent; bytes: number }[] = [],
    waiting: ((value: IteratorResult<StreamEvent>) => void)[] = [];
  const report = (error: ErrorInfo, context?: EventContext) => {
    try {
      diagnostics(error, context);
    } catch {
      /* diagnostics cannot control execution */
    }
  };
  let cancelReason: string | undefined;
  let outcome: StreamOutcome | undefined;
  const cancel = () => {
    if (closed) return;
    cancelReason ??= cancelReasonOf(external?.reason);
    controller.abort(external?.reason);
  };
  if (external?.aborted) cancel();
  else external?.addEventListener("abort", cancel, { once: true });
  const drain = () => {
    if (!queue.length && (closed || consumerEnded))
      for (const resolve of waiting.splice(0))
        resolve({ value: undefined, done: true });
  };
  const stream: Stream = {
    get id() {
      return id;
    },
    threadId,
    handleId,
    abort(reason) {
      if (closed) return;
      cancelReason ??= cancelReasonOf(reason);
      controller.abort(reason);
    },
    [Symbol.asyncIterator]() {
      if (iterated || target.kind !== "iterator")
        fail(
          "ConsumerAlreadyAttached",
          "Only one iterator consumer is allowed",
        );
      iterated = true;
      return {
        next: () => {
          const item = queue.shift();
          if (item) {
            bytes -= item.bytes;
            return Promise.resolve({ value: item.event, done: false });
          }
          return closed || consumerEnded
            ? Promise.resolve({ value: undefined, done: true })
            : new Promise((resolve) => waiting.push(resolve));
        },
        return: async () => {
          consumerEnded = true;
          queue.length = 0;
          bytes = 0;
          drain();
          return { value: undefined, done: true };
        },
      };
    },
  };
  const deliver = (event: StreamEvent) => {
    const context: EventContext = event;
    if (event.type === checkpointHooks.committed)
      lastCheckpoint = event.payload.checkpointId;
    if (target.kind === "observer") {
      notifyObserver((event) => target.observe(event), event, report);
      return;
    }
    if (consumerEnded) return;
    const resolve = waiting.shift();
    if (resolve) {
      resolve({ value: event, done: false });
      return;
    }
    if (event.type === stateChanged) {
      const pending = queue.findIndex(item => item.event.type === stateChanged);
      if (pending !== -1) bytes -= queue.splice(pending, 1)[0]!.bytes;
    }
    // One latest snapshot references the state already held by the view, not a copied backlog.
    const size = event.type === stateChanged ? 0 : encoder.encode(JSON.stringify(event)).byteLength;
    if (queue.length + 1 > limits.maxEvents || bytes + size > limits.maxBytes) {
      const error: ErrorInfo = {
        source: "beavory",
        name: "BeavoryError",
        code: "ConsumerTooSlow",
        message: "Stream consumer exceeded its buffer",
        retryable: false,
      };
      queue.length = 0;
      bytes = 0;
      consumerEnded = true;
      const failure = new EventEnvelope(
        streamHooks.error,
        {
          target: "consumer" as const,
          error,
          lastKnownCheckpointId: lastCheckpoint,
          persistedStatus: null,
          startedAt: null,
          endedAt: null,
        },
        { ...context, streamId: id, threadId, handleId },
      );
      try {
        failed(failure);
      } catch (cause) {
        report(errorInfo(cause), failure);
      }
      queue.push({
        event: failure,
        bytes: 0,
      });
      report(error, { ...context, streamId: id, threadId, handleId });
      return;
    }
    queue.push({ event, bytes: size });
    bytes += size;
  };
  return {
    stream,
    controller,
    get cancelReason() {
      return cancelReason;
    },
    get outcome() {
      return outcome;
    },
    seedState(state, checkpointId) {
      if (checkpointId) lastCheckpoint = checkpointId;
      view.update(state);
    },
    keepReason(reason) {
      cancelReason ??= reason;
    },
    setId(value) {
      id = value;
    },
    emit(definition, payload, context, handlerContext) {
      if (closed) return;
      if (definition === streamHooks.end)
        outcome = payload as StreamOutcome;
      else if (definition === streamHooks.suspended) {
        const { checkpointId: _checkpointId, ...value } =
          payload as PayloadOf<typeof streamHooks.suspended>;
        outcome = Object.freeze(value);
      }
      const timestamp = context.timestamp ?? systemClock.now();
      const identify = (value: EventContext) => ({ ...value, timestamp, streamId: id, threadId, handleId });
      const identity = identify(context);
      const event = new EventEnvelope(
        definition,
        payload,
        identity,
      ) as StreamEvent;
      const state = view.consume(event);
      deliver(event);
      if (state) {
        deliver(new EventEnvelope(stateChanged, { state }, identity));
        changed(state, () => handlerContext ? identify(handlerContext()) : identity);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      external?.removeEventListener("abort", cancel);
      drain();
      if (target.kind === "observer") target.closed?.();
    },
    admitted() {
      if (id && target.kind === "observer")
        target.admitted?.({ streamId: id, threadId });
    },
    admissionFailed() { },
    rejected(error) {
      if (target.kind === "observer") target.rejected?.(error);
    },
    withdrawn() {
      return target.kind === "observer" && !!target.withdrawn?.();
    },
  };
}
