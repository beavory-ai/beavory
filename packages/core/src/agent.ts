import { stream as streamHooks, stateChanged } from "./events/type.js";
import type { Controller } from "./controller.js";
import type { Model } from "./models/profile.js";
import type {
  ModelAdapter,
  ModelOptions,
  ModelRef,
} from "./models/contract.js";
import type { Scope, InterruptRecord, StreamLimits } from "./state/schema.js";
import { matchesScope, normalizeScope } from "./state/scope.js";
import type { StreamRecord } from "./trace/records.js";
import type { StorageBackend } from "./state/storage-ports.js";
import type { PluginHost } from "./plugins/host.js";
import {
  createDelivery,
  type Stream,
  type DeliveryTarget,
} from "./engine/delivery.js";
export type { Stream, DeliveryTarget } from "./engine/delivery.js";
import { DEFAULT_CANCEL_REASON, cancelReasonOf } from "./engine/abort.js";
import {
  errorInfo,
  errorFromInfo,
  fail,
  requireId,
  type ErrorInfo,
} from "./errors.js";
import {
  immutable,
  randomIds,
  systemClock,
  type Clock,
  type IdGenerator,
  type JsonObject,
  type JsonValue,
} from "./helpers/json.js";
import {
  normalizeInstruction,
  type Instruction,
} from "./instructions/instruction.js";

import type { MessageData } from "./messages/message.js";
import { Tool } from "./tools/tool.js";
import { execute, cancel } from "./engine/execution.js";
import type {
  ExecutionContext,
  ExecutionFrame,
  ExecutionRequest,
} from "./engine/frame.js";
export type { ExecutionFrame, ExecutionRequest } from "./engine/frame.js";
import { hook } from "./engine/hooks.js";
import {
  put,
  rows,
  commit,
  updateUsage,
  prepareMessage,
  appendMessage,
  finish,
} from "./engine/checkpoint.js";
import { services } from "./engine/services.js";
import { callAgent, refOf, readOutcome } from "./engine/call.js";
import type { ExecutionRuntime } from "./engine/runtime.js";
import { isModelAdapter } from "./models/stream.js";
import { reserveId } from "./helpers/identity.js";
import { createSignalMessage, type SendSignalOptions } from "./signal.js";
import { InputCapacity } from "./helpers/input-capacity.js";
import {
  reserveSignals,
  releaseSignals,
  findSignalTarget,
  retainedSignals,
  deliverSignal,
  clearSignals,
} from "./engine/signal-delivery.js";
import {
  resumeAgent,
  cancelRetained,
  closeStandalone,
  abortStandalone,
} from "./engine/continuation.js";

const ERROR_CODE = {
  INVALID_CONFIGURATION: "InvalidConfiguration",
  INVALID_TRANSITION: "InvalidTransition",
  DISPOSED: "Disposed",
  THREAD_NOT_FOUND: "ThreadNotFound",
  STREAM_NOT_FOUND: "StreamNotFound",
} as const;
const SUSPENDED_STATUS = "suspended";
const DEFAULT_TOOL_CONCURRENCY = 3;
const STREAM_NOT_FOUND_MESSAGE = "Execution is not active or waiting";

export type ModelSelection = ModelAdapter | Model | ModelRef;
export type AgentInput = string | MessageData | readonly MessageData[];
export interface AgentOptions<M extends ModelSelection = ModelSelection> {
  id: string;
  model: M;
  instructions?: string | Instruction;
  limits?: Partial<StreamLimits>;
  tools?: AgentTools;
}
export interface AgentTools {
  concurrency?: number;
  readonly [alias: string]: Tool | number | undefined;
}
export interface AgentExecutionOptions<M = ModelAdapter> {
  model?: M | Model | ModelRef | string;
  modelOptions?: ModelOptions<M>;
  scope?: Scope;
  context?: JsonObject;
  signal?: AbortSignal;
  limits?: Partial<StreamLimits>;
}
export interface AgentStreamOptions<
  M = ModelAdapter,
> extends AgentExecutionOptions<M> {
  id?: string;
}
export interface GenerateOutcome {
  threadId: string;
  streamId: string;
  status: StreamRecord["status"];
  output: readonly MessageData[];
  usage: import("./trace/usage.js").UsageSummary;
  interrupt: InterruptRecord | null;
  error: ErrorInfo | null;
}
export interface AgentResumeOptions {
  threadId: string;
  interruptId: string;
  value: JsonValue;
  scope?: Scope;
  signal?: AbortSignal;
}
function validateLimits(limits: Partial<StreamLimits>): void {
  for (const value of Object.values(limits))
    if (!Number.isInteger(value) || value < 1)
      fail(ERROR_CODE.INVALID_CONFIGURATION, "Limits must be positive integers");
}
export class Agent<M extends ModelSelection = ModelSelection> {
  readonly id: string;
  private readonly tools: readonly Tool[];
  /** @internal */ readonly toolConcurrency: number;
  private readonly model: M;
  private controller?: Controller;
  /** @internal */ attachController(controller: Controller): void {
    if (this.controller)
      fail("AgentAlreadyBound", "Agent already belongs to a Controller");
    this.controller = controller;
  }
  private runtime(): Controller {
    if (!this.controller)
      fail("ControllerNotReady", "Initialize a Controller for this Agent");
    return this.controller;
  }
  /** @internal */ get backend(): StorageBackend {
    return this.runtime().backend;
  }
  /** @internal */ get registry(): PluginHost {
    return this.runtime().hooks;
  }
  /** @internal */ readonly ids: IdGenerator;
  /** @internal */ readonly clock: Clock;
  private readonly configuredLimits: StreamLimits;
  private readonly instructions: Instruction;
  private readonly jobs = new Set<Promise<void>>();
  private readonly outcomes = new WeakMap<Stream, Promise<GenerateOutcome>>();
  private readonly active = new Map<string, ExecutionFrame>();
  private readonly reservedStreamIds = new Set<string>();
  /** Controller handles whose stream is waiting suspended; each can still cancel it. */
  private readonly suspendedHandles = new Map<string, { stream: Stream; detach(): void }>();
  private readonly pendingModels = new Map<string, ModelAdapter>();
  private readonly signalCapacity = new InputCapacity();
  private closed = false;
  private readonly releaseId: () => void;
  private readonly resumeAdmissions = new Map<
    string,
    Promise<ExecutionFrame>
  >();
  constructor(options: AgentOptions<M>) {
    this.id = requireId(options.id, "agent id");
    if (!options.model) fail("MissingModel", "Agent requires a default model");
    const { concurrency, ...tools } = options.tools ?? {};
    if (
      concurrency !== undefined &&
      (!Number.isInteger(concurrency) || concurrency < 1)
    )
      fail(
        ERROR_CODE.INVALID_CONFIGURATION,
        "Tool concurrency must be a positive integer",
      );
    const values = Object.values(tools);
    if (values.some((tool) => !(tool instanceof Tool)))
      fail(ERROR_CODE.INVALID_CONFIGURATION, "Agent tools must be Tool instances");
    this.tools = Object.freeze(
      Object.entries(tools).map(([name, tool]) => {
        requireId(name, "tool alias");
        const value = tool as Tool;
        return name === value.name ? value : new Tool({ ...value, name });
      }),
    );
    this.toolConcurrency = concurrency ?? DEFAULT_TOOL_CONCURRENCY;
    this.model = (
      "ref" in options.model ? options.model : immutable(options.model)
    ) as M;
    const ref = refOf(this.model);
    requireId(ref.providerId, "provider id");
    requireId(ref.modelId, "model id");
    this.ids = randomIds;
    this.clock = systemClock;
    this.instructions = normalizeInstruction(options.instructions);
    this.configuredLimits = immutable({
      maxTurns: 32,
      maxModelAttempts: 64,
      maxToolCalls: 128,
      ...options.limits,
    });
    validateLimits(this.configuredLimits);
    this.releaseId = reserveId("Agent", this.id, this);
  }
  /** Tools configured on this Agent, before execution-time plugin selection. */
  listTool(): readonly Tool[] {
    return this.tools;
  }
  /** Default model; per-execution overrides do not change this selection. */
  getModel(): M {
    return this.model;
  }
  /** Base instructions, before execution-time hook transformations. */
  getInstruction(): Instruction {
    return this.instructions;
  }
  /** Configured loop limits, including defaults; execution overrides are separate. */
  limits(): StreamLimits {
    return this.configuredLimits;
  }
  stream<T extends ModelAdapter = M extends ModelAdapter ? M : ModelAdapter>(
    input: AgentInput,
    options: AgentStreamOptions<T> = {},
  ): Stream {
    return callAgent(this, input, options, this.controller);
  }
  async generate<
    T extends ModelAdapter = M extends ModelAdapter ? M : ModelAdapter,
  >(
    input: AgentInput,
    options: AgentExecutionOptions<T> = {},
  ): Promise<GenerateOutcome> {
    const stream = this.stream(input, options);
    for await (const event of stream)
      if (event.type === streamHooks.error)
        throw errorFromInfo(event.payload.error);
    return this.outcomes.get(stream)!;
  }
  resume(options: AgentResumeOptions): Stream {
    if (this.closed) fail(ERROR_CODE.DISPOSED, "Agent closed");
    // Same rule as abort(): Session-owned work is continued through its Session.
    if (findSignalTarget(this, { threadId: options.threadId })?.sessionOwned)
      fail(ERROR_CODE.STREAM_NOT_FOUND, STREAM_NOT_FOUND_MESSAGE);
    return resumeAgent(this, options, this.controller);
  }
  async abort(streamId: string, { reason = DEFAULT_CANCEL_REASON, scope }: { reason?: string; scope?: Scope } = {}): Promise<void> {
    const box = findSignalTarget(this, { streamId });
    if (!box || box.sessionOwned || (scope !== undefined && box.scope !== undefined && !matchesScope(box.scope, scope)))
      fail(ERROR_CODE.STREAM_NOT_FOUND, STREAM_NOT_FOUND_MESSAGE);
    if (scope !== undefined && box.scope === undefined)
      await box.runtime.queries.requireThread(box.threadId, { scope });
    if (!box.admitted)
      fail(ERROR_CODE.INVALID_TRANSITION, "Execution cannot be aborted before admission");
    await box.detaching;
    const owns = () => !box.sessionOwned && findSignalTarget(this, { streamId }) === box;
    if (!owns()) fail(ERROR_CODE.STREAM_NOT_FOUND, STREAM_NOT_FOUND_MESSAGE);
    const frame = this.active.get(streamId);
    if (frame && frame.request.threadId === box.threadId) {
      // A Controller handle cancels the stream if it ends suspended while unwinding.
      this.abortSessionStream(frame.sink.stream, reason);
      return;
    }
    await (abortStandalone(this, box.threadId, reason) ?? this.cancel(box.threadId, streamId, reason));
  }
  async sendSignal(options: SendSignalOptions): Promise<void> {
    if (this.closed) fail(ERROR_CODE.DISPOSED, "Agent closed");
    this.signalCapacity.check(options);
    const message = createSignalMessage(options);
    const release = this.signalCapacity.reserve(message);
    try {
      const scope = options.scope === undefined ? undefined : normalizeScope(options.scope);
      const persist = options.persist ?? true;
      const box = findSignalTarget(this, options);
      if (options.threadId !== undefined) {
        if (!this.controller)
          fail(
            "ThreadNotSelected",
            "Thread signal targets require a live Session",
          );
        const controller = this.controller;
        if (scope !== undefined)
          await controller.queries.requireThread(options.threadId, { scope });
        const session = controller.signalSession(
          options.threadId,
          box?.frame?.request.session,
        );
        await session.receiveSignal(
          options.threadId,
          message,
          persist,
          async () => {
            let current = findSignalTarget(this, options);
            // A retained mailbox is stale once another process finished its stream.
            while (current?.admitted && !current.frame) {
              const head = await controller.queries.requireThread(
                options.threadId!,
                { scope: session.scope() },
              );
              if (head.activeStreamId === current.id) break;
              releaseSignals(this, current.id);
              current = findSignalTarget(this, options);
            }
            if (current && !current.accepting) return false;
            if (!current) {
              const head = await controller.queries.requireThread(
                options.threadId!,
                { scope: session.scope() },
              );
              if (!head.activeStreamId) return false;
              const cp = await controller.backend.checkpoints.get(
                head.currentCheckpointId,
              );
              if (!cp?.execution?.pendingInterruptId)
                fail(
                  "RecoveryRequired",
                  "Recover Thread before delivering signal",
                );
              current = retainedSignals(
                this,
                head.activeStreamId,
                head.id,
                controller,
              );
            }
            deliverSignal(
              this.executionContext(current.runtime),
              current,
              message,
              persist,
            );
            return true;
          },
        );
        return;
      }
      if (!box) fail(ERROR_CODE.STREAM_NOT_FOUND, "Signal target is not active");
      if (scope !== undefined) {
        if (box.scope === undefined) await box.runtime.queries.requireThread(box.threadId, { scope });
        else if (!matchesScope(box.scope, scope)) fail(ERROR_CODE.THREAD_NOT_FOUND, "Thread does not match query");
      }
      deliverSignal(this.executionContext(box.runtime), box, message, persist);
    } finally { release(); }
  }
  /** @internal Shared admission for Thread, Session and testing. */
  admit(
    request: ExecutionRequest,
    target: DeliveryTarget = { kind: "iterator" },
    prepare?: () => Promise<void>,
    runtime?: ExecutionRuntime,
    cleanup?: (outcome?: GenerateOutcome) => Promise<void>,
    admitted?: () => void,
  ): Stream {
    const environment = runtime ?? this.runtime();
    if (environment === this.controller) this.controller!.requireReady();
    if (this.closed) fail(ERROR_CODE.DISPOSED, "Agent closed");
    if (request.kind === "input")
      validateLimits({ ...this.configuredLimits, ...request.limits });
    const id =
      request.kind === "input"
        ? requireId(request.id ?? this.ids.next("stream"), "stream id")
        : request.kind === "recover"
          ? request.streamId
          : undefined;
    if (request.kind === "input") {
      if (this.reservedStreamIds.has(id!) || this.active.has(id!))
        fail("RegistrationConflict", "Stream ID already in use: " + id);
      request = { ...request, id };
    }
    if (
      !request.adapter &&
      isModelAdapter(this.model) &&
      request.model?.providerId === this.model.ref.providerId &&
      request.model.connectionId === this.model.ref.connectionId
    ) {
      request = {
        ...request,
        adapter:
          request.model.modelId === this.model.ref.modelId
            ? this.model
            : this.model.withModel?.(request.model.modelId),
      };
    }
    const sink = createDelivery(
      request.threadId,
      this.ids,
      target,
      request.signal,
      environment.report,
      undefined,
      id,
      (state, context) => {
        const session = request.session;
        void environment.hooks
          .dispatch(
            stateChanged,
            { state: session?.state.get() ?? state },
            { ...context, ...(session ? { session } : {}) },
          )
          .catch((error) => environment.report(errorInfo(error), context));
      },
      (event) => {
        const release = registry.retain();
        void environment.hooks
          .dispatch(streamHooks.error, event.payload, { ...event }, registry)
          .finally(release)
          .catch((error) => environment.report(errorInfo(error), event));
      },
    );
    const registry = environment.hooks.capture();
    // Standalone handles get the same behaviour from retainStandalone; Session streams have Session.abort.
    const handled = environment === this.controller && !request.session;
    let requested: string | undefined;
    if (handled) {
      const stream = sink.stream,
        abort = stream.abort.bind(stream);
      stream.abort = (reason) => {
        if (this.suspendedHandles.get(stream.id!)?.stream === stream && !this.active.has(stream.id!))
          this.cancelSuspended(stream, cancelReasonOf(reason), environment);
        else {
          requested ??= cancelReasonOf(reason);
          abort(reason);
        }
      };
    }
    if (handled && request.kind !== "input") {
      // A continuation takes over from the suspended handle, which then lets go of its signal.
      const notify = sink.admitted;
      sink.admitted = () => {
        this.releaseSuspended(sink.stream.id!);
        notify();
      };
    }
    if (request.kind === "input") this.reservedStreamIds.add(id!);
    reserveSignals(this, request, environment);
    if (admitted) {
      const notify = sink.admitted;
      sink.admitted = () => {
        admitted();
        notify();
      };
    }
    const outcome = (async () => {
      let entered = false;
      let result: GenerateOutcome | undefined;
      try {
        await prepare?.();
        if (this.closed) fail(ERROR_CODE.DISPOSED, "Agent closed");
        entered = true;
        const failure = await execute(
          this.executionContext(environment),
          request,
          sink,
          registry,
        );
        if (failure !== undefined && errorInfo(failure).source === "provider")
          throw failure;
        result = await readOutcome(environment, sink.stream);
        if (handled) this.holdSuspended(sink.stream, result, requested, request.signal, environment);
        return result;
      } catch (error) {
        environment.report(errorInfo(error));
        const context = {
          controllerId: environment.id,
          agentId: this.id,
          threadId: request.threadId,
          streamId: sink.stream.id,
          handleId: sink.stream.handleId,
          timestamp: this.clock.now(),
        };
        const payload = {
          target: "execution" as const,
          error: errorInfo(error),
          lastKnownCheckpointId: null,
          persistedStatus: null,
          startedAt: null,
          endedAt: null,
        };
        if (!entered) {
          await environment.hooks
            .dispatch(streamHooks.error, payload, context, registry)
            .catch((cause) => environment.report(errorInfo(cause), context));
          await registry.release();
        }
        sink.emit(streamHooks.error, payload, context);
        sink.rejected(errorInfo(error));
        sink.close();
        throw error;
      } finally {
        if (sink.stream.id && (request.kind === "input" || result))
          releaseSignals(this, sink.stream.id, result);
        if (
          (request.kind === "input" || result) &&
          result?.status !== SUSPENDED_STATUS &&
          sink.stream.id
        )
          this.reservedStreamIds.delete(sink.stream.id);
        await cleanup?.(result);
      }
    })();
    this.outcomes.set(sink.stream, outcome);
    const job = outcome.then(
      () => { },
      () => { },
    );
    this.jobs.add(job);
    void job.then(() => this.jobs.delete(job));
    return sink.stream;
  }
  private executionContext(
    runtime: ExecutionRuntime = this.runtime(),
  ): ExecutionContext {
    const execution: ExecutionContext = {
      agent: this,
      runtime,
      active: this.active,
      pendingModels: this.pendingModels,
      resumeAdmissions: this.resumeAdmissions,
      ids: this.ids,
      clock: this.clock,
      toolConcurrency: this.toolConcurrency,
      hook: (frame, definition, payload, toolExecutionId) =>
        hook(execution, frame, definition, payload, toolExecutionId),
      put,
      rows,
      commit: (frame, cause, change) => commit(execution, frame, cause, change),
      updateUsage: (frame) => updateUsage(execution, frame),
      prepareMessage: (frame, message) =>
        prepareMessage(execution, frame, message),
      appendMessage: (frame, message, change) =>
        appendMessage(execution, frame, message, change),
      services: (frame, toolExecutionId, toolName) =>
        services(execution, frame, toolExecutionId, toolName),
      finish: (frame, status, reason, error) =>
        finish(execution, frame, status, reason, error),
      report: (error) => runtime.report(errorInfo(error)),
    };
    return execution;
  }
  private holdSuspended(
    stream: Stream,
    outcome: GenerateOutcome,
    requested: string | undefined,
    signal: AbortSignal | undefined,
    runtime: ExecutionRuntime,
  ): void {
    this.releaseSuspended(outcome.streamId);
    if (outcome.status !== SUSPENDED_STATUS || this.active.has(outcome.streamId)) return;
    // The delivery stops listening when it closes; the waiting handle keeps honouring the signal.
    const reason = requested ?? (signal?.aborted ? cancelReasonOf(signal.reason) : undefined);
    if (reason !== undefined) return this.cancelSuspended(stream, reason, runtime);
    const listener = () => stream.abort(cancelReasonOf(signal!.reason));
    signal?.addEventListener("abort", listener, { once: true });
    this.suspendedHandles.set(outcome.streamId, {
      stream,
      detach: () => signal?.removeEventListener("abort", listener),
    });
  }
  /** Forget a suspended handle and detach it from its signal. */
  private releaseSuspended(streamId: string): void {
    this.suspendedHandles.get(streamId)?.detach();
    this.suspendedHandles.delete(streamId);
  }
  private cancelSuspended(stream: Stream, reason: string, runtime: ExecutionRuntime): void {
    this.releaseSuspended(stream.id!);
    void this.cancel(stream.threadId, stream.id!, reason).catch((error) =>
      runtime.report(errorInfo(error)),
    );
  }
  /** @internal */ abortSessionStream(stream: Stream, reason: string): void {
    const frame = stream.id ? this.active.get(stream.id) : undefined;
    if (frame?.sink.stream === stream) frame.cancelReason = reason;
    stream.abort(reason);
  }
  /** @internal */ async cancel(
    threadId: string,
    streamId: string,
    reason = DEFAULT_CANCEL_REASON,
    target: DeliveryTarget = { kind: "observer", observe: () => { } },
    context: Pick<ExecutionRequest, "session" | "thread"> = {},
  ): Promise<void> {
    return cancelRetained(this, threadId, reason, (runtime) =>
      cancel(
        this.executionContext(runtime ?? this.runtime()),
        threadId,
        streamId,
        reason,
        target,
        context,
      ),
    ).then(() => {
      this.releaseSuspended(streamId);
      this.reservedStreamIds.delete(streamId);
      releaseSignals(this, streamId, { status: "cancelled" });
    });
  }
  async shutdown(): Promise<void> {
    this.closed = true;
    for (const frame of this.active.values())
      frame.sink.controller.abort("Controller disposed");
    await Promise.allSettled([...this.jobs]);
    await clearSignals(this);
    await closeStandalone(this);
    this.pendingModels.clear();
    for (const id of [...this.suspendedHandles.keys()]) this.releaseSuspended(id);
    this.releaseId();
  }
}
