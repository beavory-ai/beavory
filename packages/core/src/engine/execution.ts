import { ExecutionPhase } from "../state/schema.js";
import {
  stream as streamHooks,
  model as modelHooks,
  input as inputHooks,
  stateChanged,
} from "../events/type.js";
import { BeavoryError, errorInfo, errorFromInfo, fail } from "../errors.js";

import type { RegistryLease } from "../plugins/registry.js";
import type { Lease } from "../state/storage-ports.js";
import {
  TERMINAL_STREAM_STATUSES,
  TOOL_OUTCOME_UNKNOWN,
  type ModelAttemptRecord,
  type StreamRecord,
} from "../trace/records.js";
import type { EventContext } from "../events/definition.js";
import type { RuntimeState } from "../runtime-state.js";
import { aggregateUsage } from "../trace/usage.js";
import { bindExecutionModel } from "../models/stream.js";
import { loop } from "../loop.js";
import {
  createDelivery,
  type Attachment,
  type DeliveryTarget,
} from "./delivery.js";
import {
  createFrame,
  INITIAL_STREAM_CURSOR,
  watchLease,
  type ExecutionContext,
  type ExecutionFrame,
  type ExecutionRequest,
  OWNERSHIP_LOST,
} from "./frame.js";
import { LEASE_TTL_MS } from "../state/threads.js";
import { awaitedHook, eventContext } from "./hooks.js";
import { isSuspension } from "./interrupt.js";
import { streamOutcome } from "./outcome.js";
import { prepareResume, prepareRecovery, restoreFrame, takeOver } from "./resume.js";
import {
  bindSignals,
  detachSignals,
  attachSignals,
  signalMessages,
  failAdmission,
} from "./signal-delivery.js";
import { immutable } from "../helpers/json.js";
import { structuredOutputMode } from "./output.js";
import { abortable, DEFAULT_CANCEL_REASON } from "./abort.js";
import { trialOf } from "./trial.js";

const ERROR_CODE = {
  CANCELLED: "Cancelled",
  STORAGE_UNAVAILABLE: "StorageUnavailable",
  COMMIT_CONFLICT: "CommitConflict",
  OWNERSHIP_LOST,
  RECOVERY_REQUIRED: "RecoveryRequired",
} as const;
/** Errors that mean another owner may hold the Thread, so this execution cannot finalize it. */
const OWNERSHIP_ERRORS: readonly string[] = [ERROR_CODE.COMMIT_CONFLICT, ERROR_CODE.OWNERSHIP_LOST];
const INTERRUPTED_STATUS = "interrupted";
const OWNER_ACTIVE = "OwnerActive";

export async function execute(
  execution: ExecutionContext,
  request: ExecutionRequest,
  sink: Attachment,
  registry: RegistryLease,
): Promise<unknown> {
  let frame: ExecutionFrame | undefined;
  let pendingLease: Lease | undefined;
  try {
    if (sink.controller.signal.aborted)
      fail(ERROR_CODE.CANCELLED, "Execution cancelled before admission");
    if (request.kind === "resume") {
      frame = await attachSignals(execution, request.threadId, () =>
        prepareResume(execution, request, sink, registry),
      );
      execution.active.set(frame.stream.id, frame);
      watchLease(execution, frame);
      sink.admitted();
      await execution.hook(frame, streamHooks.resumed, {
        checkpointId: frame.cp.id,
        interruptId: request.interruptId,
        reason: "response",
        structuredOutput: structuredOutputMode(frame.cp.execution!.output),
      });
      const cursor = frame.cp.execution!.handlerCursor;
      if (cursor?.eventId === modelHooks.recover) {
        const result = await execution.hook(
          frame,
          modelHooks.recover,
          cursor.payload as any,
        );
        if (result?.decision !== "retry")
          fail("ProviderError", "Recovery policy declined retry");
        frame.cp.execution!.phase = ExecutionPhase.BeforeModel;
        await execution.commit(frame, "ExecutionTransition");
      }
      await loop(frame, execution);
      return;
    }
    if (request.kind === "recover") {
      frame = await attachSignals(execution, request.threadId, () =>
        prepareRecovery(execution, request, sink, registry),
      );
      execution.active.set(frame.stream.id, frame);
      sink.admitted();
      if (frame.cp.execution?.pendingInterruptId) {
        const interrupt = await execution.runtime.backend.executions.get(
          "interrupts",
          frame.cp.execution.pendingInterruptId,
          { threadId: request.threadId },
        );
        await execution.updateUsage(frame);
        await execution.hook(frame, streamHooks.suspended, {
          ...streamOutcome(frame, interrupt!),
          checkpointId: frame.cp.id,
        });
        return;
      }
      if (frame.stream.status === INTERRUPTED_STATUS) {
        await finishCancellation(
          execution,
          frame,
          TOOL_OUTCOME_UNKNOWN,
        );
        return;
      }
      await execution.hook(frame, streamHooks.resumed, {
        checkpointId: frame.cp.id,
        interruptId: null,
        reason: "recovery",
        structuredOutput: structuredOutputMode(frame.cp.execution!.output),
      });
      await loop(frame, execution);
      return;
    }
    await execution.runtime.queries.requireIdleThread(request.threadId);
    let leaseSentAt = Date.now();
    const acquire = () => execution.runtime.backend.ownership.acquire({
      threadId: request.threadId,
      ownerToken: execution.ids.next("owner"),
      ttlMs: LEASE_TTL_MS,
    });
    // What another Session ended gives the Thread back after its last hooks. Nothing of this input is stored yet.
    const held = request.session && execution.agent.held(request.threadId, true);
    const lease = await acquire().catch(async (error) => {
      if (!held || errorInfo(error).code !== OWNER_ACTIVE) throw error;
      await abortable(held.catch(() => { }), sink.controller.signal, () => new BeavoryError(ERROR_CODE.CANCELLED, "Execution cancelled before admission"));
      leaseSentAt = Date.now();
      return acquire();
    });
    pendingLease = lease;
    const head = await execution.runtime.queries.requireIdleThread(request.threadId);
    const cp = structuredClone(
      (await execution.runtime.backend.checkpoints.get(
        head.currentCheckpointId,
      ))!,
    );
    const streamId = request.id!,
      usage = aggregateUsage([]);
    if (await execution.runtime.backend.executions.get("streams", streamId))
      fail("RegistrationConflict", "Stream ID already exists: " + streamId);
    const stream: StreamRecord = {
      id: streamId,
      agentId: execution.agent.id,
      threadId: request.threadId,
      scope: head.scope,
      triggerMessageId: null,
      status: "running",
      reason: null,
      startedAt: execution.clock.now(),
      endedAt: null,
      durationMs: null,
      error: null,
      directUsage: usage,
      outputMessageIds: [],
      output: null,
    };
    takeOver(execution, request, stream);
    frame = createFrame(execution, {
      request,
      sink,
      registry,
      lease,
      leaseSentAt,
      cp,
      storedMessages: cp.state.messages,
      stream,
      records: new Map(),
      admitted: false,
    });
    execution.put(frame, "streams", stream);
    sink.setId(streamId);
    execution.active.set(streamId, frame);
    watchLease(execution, frame);
    cp.execution = {
      timing: { completedActiveMs: 0, segmentOpen: true, complete: true },
      streamId,
      turnId: null,
      phase: ExecutionPhase.BeforeTurn,
      model: request.model,
      ...(request.modelOptions ? { modelOptions: request.modelOptions } : {}),
      ...(request.disabledTools?.length ? { disabledTools: request.disabledTools } : {}),
      baseInstructions: trialOf(request.signal)?.instructions ?? execution.agent.getInstructions(),
      pendingToolExecutionIds: [],
      pendingInterruptId: null,
      context: request.context ?? null,
      output: request.output ?? null,
      handlerCursor: null,
      budgets: {
        turns: 0,
        modelAttempts: 0,
        toolCalls: 0,
        outputRetries: 0,
        limits: { ...execution.agent.getLimits(), ...request.limits },
      },
      registryManifest: [
        // Records are independent of conversations, so continuing never needs their definitions.
        ...registry.values.filter((r) => r.kind !== "record").map((r) => ({
          pluginId: r.pluginId,
          kind: r.kind,
          id: r.id,
          version: r.version,
          pluginVersion: r.pluginVersion,
          configurationId: r.configurationId,
          requiredForContinuation: true,
        })),
        ...registry.handlers.map((r) => ({
          pluginId: r.pluginId,
          kind: "handler",
          id: r.id,
          version: r.version,
          pluginVersion: r.pluginVersion,
          configurationId: r.configurationId,
          requiredForContinuation: r.kind !== "notification",
        })),
      ],
    };
    bindExecutionModel(registry, cp.execution, request.adapter);
    bindSignals(execution, frame);
    const input = await execution.hook(frame, inputHooks.prepare, {
      messages: request.input,
    });
    if (input.rejected) throw errorFromInfo(input.rejected);
    const transientInput = request.initialSignal?.persist === false;
    if (transientInput)
      frame.signals!.transientInput = immutable(input.messages);
    for (const message of input.messages) {
      if (transientInput) {
        const value = await execution.prepareMessage(frame, message);
        frame.signals!.applied.push({
          after: cp.state.messages.at(-1)?.id ?? null,
          message: value,
        });
        continue;
      }
      cp.state = {
        ...cp.state,
        messages: [
          ...cp.state.messages,
          await execution.prepareMessage(frame, message),
        ],
      };
    }
    stream.triggerMessageId = transientInput
      ? null
      : (input.messages[0]?.id ?? null);
    if (!input.handled) cp.execution.handlerCursor = INITIAL_STREAM_CURSOR;
    await execution.commit(frame, "InputCommitted");
    sink.seedState({ messages: signalMessages(frame) });
    frame.admitted = true;
    bindSignals(execution, frame);
    sink.admitted();
    await execution.hook(frame, streamHooks.started, {
      model: request.model,
      checkpointId: frame.cp.id,
      startedAt: stream.startedAt,
      structuredOutput: structuredOutputMode(frame.cp.execution!.output),
    });
    await execution.hook(frame, inputHooks.received, {
      messages: input.messages,
    });
    if (input.handled) {
      for (const message of input.handled.output)
        await execution.appendMessage(frame, await execution.prepareMessage(frame, message));
      await execution.finish(frame, "completed", null);
      if (!frame.stream.endedAt) await loop(frame, execution);
      return;
    }
    await loop(frame, execution, input.messages);
  } catch (error) {
    if (isSuspension(error)) {
      // A continuation whose preparation suspended (model.recover) committed and reported it: it was admitted and ended suspended.
      if (!frame && request.kind !== "input") { sink.admitted(); return; }
      // A new input's suspension before admission fails it instead, so waiting signals and aborts settle.
      if (frame?.admitted) return;
    }
    // Settled before stream.error hooks: a handler awaiting abort must not wait for this failed admission.
    if (!frame?.admitted) {
      sink.admissionFailed();
      if (sink.stream.id) failAdmission(execution.agent, sink.stream.id);
    }
    if (frame?.ownershipError)
      error = new BeavoryError(ERROR_CODE.OWNERSHIP_LOST, "Execution ownership was lost");
    const info = errorInfo(error);
    const { cancelReason } = sink;
    if (
      frame?.admitted &&
      info.source !== "storage" &&
      info.code !== ERROR_CODE.STORAGE_UNAVAILABLE &&
      !OWNERSHIP_ERRORS.includes(info.code) &&
      (info.code !== ERROR_CODE.RECOVERY_REQUIRED || cancelReason !== undefined)
    ) {
      try {
        if (cancelReason !== undefined && frame.cp.execution) {
          await finishCancellation(execution, frame, cancelReason);
          return;
        }
        await execution.finish(
          frame,
          sink.controller.signal.aborted ? "cancelled" : "failed",
          cancelReason ?? info.code,
          info,
        );
        return error;
      } catch (finalizeError) {
        error = finalizeError;
      }
    }
    const finalError = errorInfo(error);
    // A Session input its caller cancelled before admission never started: the Session discards it, nothing failed.
    if (request.session && request.kind === "input" && !frame?.admitted &&
      sink.cancelReason !== undefined && finalError.code === ERROR_CODE.CANCELLED) {
      sink.rejected(finalError);
      return error;
    }
    // In-memory status may be ahead of a step that failed; report what the last one that succeeded holds.
    const committed = frame?.lastStep.records.get("streams:" + frame.stream.id);
    const persisted = committed ? (JSON.parse(committed) as { data: StreamRecord }).data : null;
    const persistedStatus = persisted?.status ?? null;
    const context = {
      ...eventContext(execution, frame),
      timestamp: execution.clock.now(),
      streamId: sink.stream.id,
      threadId: request.threadId,
      handleId: sink.stream.handleId,
      context: frame?.cp.execution?.context ?? frame?.endedContext ?? null,
    };
    execution.runtime.report(finalError, context);
    // The last step left the stream interrupted (it needs recover): that is its outcome, unless another owner took over.
    if (
      frame &&
      persistedStatus === INTERRUPTED_STATUS &&
      !OWNERSHIP_ERRORS.includes(finalError.code)
    ) {
      await execution.updateUsage(frame);
      await execution.hook(frame, streamHooks.end, {
        ...streamOutcome(frame, null, INTERRUPTED_STATUS),
        endedAt: null,
        error: persisted!.error ?? finalError,
      });
      return error;
    }
    const payload = {
      target: "execution" as const,
      error: finalError,
      lastKnownCheckpointId: frame?.cp.id ?? null,
      persistedStatus,
      startedAt: frame?.stream.startedAt ?? null,
      endedAt: frame?.stream.endedAt ?? null,
    };
    await awaitedHook(execution, frame, streamHooks.error, () => execution.runtime.hooks
      .dispatch(streamHooks.error, payload, context, registry))
      .catch((cause) => execution.runtime.report(errorInfo(cause), context));
    sink.emit(streamHooks.error, payload, context);
    sink.rejected(finalError);
    return error;
  } finally {
    if (frame) {
      if (TERMINAL_STREAM_STATUSES.includes(frame.stream.status) || !frame.admitted)
        execution.pendingModels.delete(frame.request.threadId);
      frame.stopHeartbeat?.();
      try {
        await detachSignals(frame, () =>
          execution.runtime.backend.ownership.release(frame!.lease),
        );
      } catch {
        /* recovery uses lease expiry */
      }
      // Findable until here, so an abort waits for this run's end; a resume may have replaced it once the lease was free.
      if (execution.active.get(frame.stream.id) === frame) {
        execution.active.delete(frame.stream.id);
        execution.agent.released(request, sink.outcome);
      }
    } else if (pendingLease) {
      try {
        await execution.runtime.backend.ownership.release(pendingLease);
      } catch {
        /* lease expiry remains authoritative */
      }
    }
    await registry.release();
    sink.close();
  }
}

async function finishCancellation(
  execution: ExecutionContext,
  frame: ExecutionFrame,
  reason: string,
): Promise<void> {
  for (const interrupt of execution.rows<
    import("../state/schema.js").InterruptRecord
  >(frame, "interrupts"))
    if (interrupt.streamId === frame.stream.id && interrupt.status === "pending") {
      interrupt.status = "cancelled";
      interrupt.resolvedAt = execution.clock.now();
    }
  for (const attempt of execution.rows<ModelAttemptRecord>(frame, "model_attempts"))
    if (attempt.streamId === frame.stream.id && attempt.status === "running") {
      attempt.status = "cancelled";
      attempt.endedAt = execution.clock.now();
    }
  await execution.hook(frame, streamHooks.cancel, { reason });
  await execution.finish(frame, "cancelled", reason);
}

export async function cancel(
  execution: ExecutionContext,
  threadId: string,
  streamId: string,
  reason = DEFAULT_CANCEL_REASON,
  target: DeliveryTarget = { kind: "observer", observe: () => { } },
  context: Pick<ExecutionRequest, "session" | "thread"> = {},
): Promise<void> {
  let snapshot: { state: RuntimeState; context: EventContext } | undefined;
  const registry = execution.runtime.hooks.capture(),
    sink = createDelivery(
      threadId,
      execution.ids,
      target,
      undefined,
      execution.runtime.report,
      undefined,
      undefined,
      (state, context) => { snapshot = { state, context: context() }; },
    );
  let frame: ExecutionFrame | undefined;
  try {
    frame = await attachSignals(execution, threadId, () =>
      restoreFrame(
        execution,
        { ...context, kind: "recover", threadId, streamId },
        sink,
        registry,
        false,
      ),
    );
    watchLease(execution, frame);
    await finishCancellation(execution, frame, reason);
    const last = snapshot;
    if (last)
      await awaitedHook(execution, frame, stateChanged, () => execution.runtime.hooks.dispatch(
        stateChanged,
        { state: last.state },
        { ...last.context, ...context },
        registry,
      )).catch(error => execution.runtime.report(errorInfo(error)));
    execution.pendingModels.delete(threadId);
  } catch (error) {
    // Still waiting, so it keeps taking signals and aborts.
    if (frame?.signals) frame.signals.accepting = true;
    throw error;
  } finally {
    if (frame) {
      frame.stopHeartbeat?.();
      await detachSignals(frame, () =>
        execution.runtime.backend.ownership.release(frame!.lease),
      ).catch(() => {
        /* the cancel's own result stands; lease expiry remains authoritative */
      });
    }
    await registry.release();
    sink.close();
  }
}
