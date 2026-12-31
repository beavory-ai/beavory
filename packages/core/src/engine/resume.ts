import { checkToolContexts } from "./execution-context.js";
import { bindExecutionModel } from "../models/stream.js";
import { model as modelHooks, stream as streamHooks, tool as toolHooks, turn as turnHooks } from "../events/type.js";

import { STREAM_STATUS, TERMINAL_STREAM_STATUSES, type ModelAttemptRecord, type StreamRecord, type ToolExecutionRecord } from "../trace/records.js";
import type { Attachment } from "./delivery.js";
import {
  createFrame,
  INITIAL_STREAM_CURSOR,
  loadRecords,
  watchLease,
  type ExecutionContext,
  type ExecutionFrame,
  type ExecutionRequest,
} from "./frame.js";
import { LEASE_TTL_MS } from "../state/threads.js";
import { planRecovery } from "./recovery.js";
import { recoverTools } from "./tool-executor.js";
import { fail, type ErrorInfo } from "../errors.js";
import { immutable, type JsonValue } from "../helpers/json.js";
import { checkJson, DATA_TARGET, invalid, parseData } from "../helpers/schema-data.js";
import type { Tool } from "../tools/tool.js";
import { canonicalJson } from "../state/commit.js";
import type { StorageBackend } from "../state/storage-ports.js";
import type { RegistryLease } from "../plugins/registry.js";
import { isSuspension, type InterruptionDefinition } from "./interrupt.js";
import { bindSignals, detachSignals } from "./signal-delivery.js";
import type { ControlDecision } from "../events/type.js";
import { isTerminalDecision, validateDecision } from "../events/decision.js";
import { ExecutionPhase, type Checkpoint, type ExecutionPosition, type InterruptRecord } from "../state/schema.js";

const EXECUTION_TRANSITION = "ExecutionTransition";
const TERMINAL_CAUSE = "Terminal";

const RESOLVE_REJECTED_ISSUE = "resolve rejected the response";
const RESOLVED_DECISION_ISSUE = "resolved decision is invalid for ";
const RESOLVE_SUSPENDED_ISSUE = "resolve must return a resolved decision";
const ERROR_CODE = {
  RESUME_INCOMPATIBLE: "ResumeIncompatible",
  ALREADY_TERMINAL: "AlreadyTerminal",
  INVALID_DATA: "InvalidData",
} as const;
const OUTPUT_FAILURE_MESSAGE = "An execution that failed on its output cannot be retried; send new input instead";
export function phaseForEvent(id: string): ExecutionPhase {
  const phases: Record<string, ExecutionPhase> = {
    [streamHooks.before]: ExecutionPhase.BeforeTurn,
    [toolHooks.before]: ExecutionPhase.BeforeTool,
    [modelHooks.select]: ExecutionPhase.BeforeModel,
    [modelHooks.recover]: ExecutionPhase.ModelPending,
    [turnHooks.decision]: ExecutionPhase.TurnBoundary,
  };
  return (
    phases[id] ??
    fail(ERROR_CODE.RESUME_INCOMPATIBLE, "Unsupported interruption boundary")
  );
}
export function validateManifest(
  manifest: readonly {
    kind: string;
    id: string;
    version: number;
    requiredForContinuation: boolean;
    pluginVersion?: number;
    configurationId?: string | null;
  }[],
  registry: RegistryLease,
  modelOverride?: { providerId: string },
): void {
  for (const requirement of manifest) {
    if (!requirement.requiredForContinuation) continue;
    if (requirement.kind === "provider" && modelOverride) continue;
    const present =
      requirement.kind === "handler"
        ? registry.handlers.find(
          (r) => r.id === requirement.id && r.version === requirement.version,
        )
        : registry.values.find(
          (r) =>
            r.kind === requirement.kind &&
            r.id === requirement.id &&
            r.version === requirement.version,
        );
    if (!present)
      fail(
        ERROR_CODE.RESUME_INCOMPATIBLE,
        "Required contract is missing: " + requirement.id,
      );
    if (
      (requirement.pluginVersion !== undefined &&
        present.pluginVersion !== requirement.pluginVersion) ||
      (requirement.configurationId !== undefined &&
        present.configurationId !== requirement.configurationId)
    )
      fail(ERROR_CODE.RESUME_INCOMPATIBLE, "Plugin configuration/version changed");
  }
}
export async function validateResume(
  backend: StorageBackend,
  registry: RegistryLease,
  threadId: string,
  interruptId: string,
  value: JsonValue,
  found?: (interrupt: InterruptRecord) => void,
): Promise<{
  interrupt: InterruptRecord;
  decision: ControlDecision | null;
  value?: JsonValue;
}> {
  const interrupt = await backend.executions.get("interrupts", interruptId, {
    threadId,
  });
  if (!interrupt)
    fail("InterruptNotFound", "Interrupt does not belong to thread");
  found?.(interrupt);
  if (interrupt.status !== "pending")
    fail("AlreadyResumed", "Interrupt already consumed");
  if (interrupt.kind === "tool-result") {
    const registration = registry.values.find(
      (r) => r.kind === "tool" && r.id === interrupt.definitionId,
    );
    const tool = registration?.value as Tool | undefined;
    if (
      !tool ||
      registration!.pluginId !== interrupt.pluginId ||
      registration!.version !== interrupt.definitionVersion ||
      canonicalJson(tool.responseJsonSchema) !==
      canonicalJson(interrupt.responseJsonSchema)
    )
      fail(ERROR_CODE.RESUME_INCOMPATIBLE, "Waiting tool contract changed");
    const details = { tool: tool.name };
    if (!tool.responseSchema) checkJson(value, DATA_TARGET.RESPONSE, details);
    const parsed = tool.responseSchema
      ? parseData(tool.responseSchema, value, DATA_TARGET.RESPONSE, details)
      : value;
    return { interrupt, decision: null, value: immutable(parsed) as JsonValue };
  }
  const binding = registry.find<{
    definition: InterruptionDefinition;
    pluginId: string;
  }>("interruption", interrupt.definitionId);
  if (
    !binding ||
    binding.pluginId !== interrupt.pluginId ||
    binding.definition.version !== interrupt.definitionVersion
  )
    fail(
      ERROR_CODE.RESUME_INCOMPATIBLE,
      "Interruption definition is missing or incompatible",
    );
  const details = { interruption: binding.definition.id };
  const parsed = parseData(binding.definition.responseSchema, value, DATA_TARGET.RESPONSE, details);
  let decision: ControlDecision;
  try {
    decision = binding.definition.resolve(parsed, interrupt.payload);
    immutable(decision);
  } catch (error) {
    invalid(DATA_TARGET.RESPONSE, [RESOLVE_REJECTED_ISSUE], details, error);
  }
  if ((decision as ControlDecision).decision === "suspend")
    invalid(DATA_TARGET.RESPONSE, [RESOLVE_SUSPENDED_ISSUE], details);
  return { interrupt, decision: immutable(decision) };
}

/** A continuation parses with the schema it is given or the Agent's, which must be the one the execution stored (both absent counts as equal). */
function checkOutput(position: ExecutionPosition, request: Pick<ExecutionRequest, "output">): void {
  if (request.output?.fingerprint !== position.output?.fingerprint)
    fail(ERROR_CODE.RESUME_INCOMPATIBLE, "Output schema changed");
}

/** Records whose call runs the execution from here on; true when that changed. */
export function takeOver(execution: ExecutionContext, request: ExecutionRequest, stream: StreamRecord): boolean {
  const owner = request.session ? undefined : execution.agent.id;
  if (stream.directAgentId === owner) return false;
  if (owner === undefined) delete stream.directAgentId;
  else stream.directAgentId = owner;
  return true;
}

/** Overrides given on a continuation replace the stored values for the rest of the execution. */
function continueWith(
  position: ExecutionPosition,
  request: Pick<ExecutionRequest, "limits" | "modelOptions" | "disabledTools" | "context">,
): void {
  if (request.limits)
    position.budgets.limits = { ...position.budgets.limits, ...request.limits };
  if (request.context !== undefined) position.context = request.context;
  if (request.disabledTools) position.disabledTools = request.disabledTools;
  if (request.modelOptions)
    position.modelOptions = { ...position.modelOptions, ...request.modelOptions };
}

/**
 * The position a failed execution can be retried from: the Thread head must still be the failure's
 * Terminal checkpoint, whose parent holds the position; null once anything else ran.
 */
export async function retryPosition(backend: StorageBackend, head: Checkpoint): Promise<Checkpoint | null> {
  if (head.cause !== TERMINAL_CAUSE || !head.parentCheckpointId) return null;
  return structuredClone(await backend.checkpoints.get(head.parentCheckpointId));
}

/**
 * Load a recover target's frame. Recover also retries a failed execution from the last position it committed;
 * cancel passes `recovering: false`, which neither checks the manifest nor accepts a failed execution.
 */
export async function restoreFrame(
  execution: ExecutionContext,
  request: Extract<ExecutionRequest, { kind: "recover" }>,
  sink: Attachment,
  registry: RegistryLease,
  recovering = true,
): Promise<ExecutionFrame> {
  const { backend } = execution.runtime;
  const head = await backend.threads.get(request.threadId);
  if (!head) fail("ThreadNotFound", "Thread not found");
  const stored = await backend.executions.get(
    "streams",
    request.streamId,
    { threadId: request.threadId },
  );
  if (!stored) fail("StreamNotFound", "Execution not found");
  const retry = recovering && stored.status === STREAM_STATUS.FAILED;
  if (!retry && TERMINAL_STREAM_STATUSES.includes(stored.status))
    fail(ERROR_CODE.ALREADY_TERMINAL, "Execution already ended");
  // The retry position follows the committed answer, so a retry would only parse the same text again.
  if (retry && stored.error?.code === ERROR_CODE.INVALID_DATA && stored.error.details?.target === DATA_TARGET.OUTPUT)
    fail(ERROR_CODE.ALREADY_TERMINAL, OUTPUT_FAILURE_MESSAGE);
  const cp = structuredClone((await backend.checkpoints.get(head.currentCheckpointId))!);
  const position = retry ? await retryPosition(backend, cp) : cp;
  if (position?.execution?.streamId !== request.streamId)
    fail("InvalidTransition", "Execution is not current thread work");
  const storedMessages = cp.state.messages;
  // The next commit follows the head, carrying the position's history and state without the failure's closing, which only
  // added messages: the position's history is the start of the head's.
  cp.state = { ...position.state, messages: storedMessages.slice(0, position.state.messages.length) };
  cp.execution = position.execution;
  if (recovering) {
    validateManifest(position.execution.registryManifest, registry, request.model);
    checkToolContexts(registry.list("tool"), request.context ?? position.execution.context);
    checkOutput(position.execution, request);
  }
  const leaseSentAt = Date.now();
  const lease = await backend.ownership.acquire({
    threadId: request.threadId,
    ownerToken: execution.ids.next("owner"),
    ttlMs: LEASE_TTL_MS,
  });
  try {
    const records = await loadRecords(
      execution, request.threadId, request.streamId, retry ? position.id : undefined,
    );
    // The position does not hold how its turn ended or a turn that began after it: a completed turn stays completed, and a
    // turn that never reached its model call starts again under its own id.
    if (retry)
      for (const [key, record] of await loadRecords(execution, request.threadId, request.streamId))
        if (record.kind === "turns" && (record.data.status === "completed" || !records.has(key))) records.set(key, record);
    const stream = (
      records.get("streams:" + request.streamId) as { data: StreamRecord }
    ).data;
    const frame = createFrame(execution, {
      request,
      sink,
      registry,
      lease,
      leaseSentAt,
      cp,
      storedMessages,
      stream,
      records,
      admitted: true,
    });
    // Rows rewound to the position differ from what storage holds: write them all with the next commit.
    if (retry) frame.stored.records.clear();
    if (recovering)
      bindExecutionModel(
        registry,
        cp.execution!,
        frame.request.adapter,
        request.model,
      );
    sink.setId(stream.id);
    return frame;
  } catch (error) {
    await execution.runtime.backend.ownership.release(lease);
    throw error;
  }
}

function interruptAttempt(execution: ExecutionContext, attempt: ModelAttemptRecord): ErrorInfo {
  attempt.status = "interrupted";
  attempt.endedAt = execution.clock.now();
  return attempt.error = {
    source: "beavory",
    name: "BeavoryError",
    code: "InterruptedModelCall",
    message: "Provider outcome was not committed",
    retryable: true,
  };
}

export async function prepareRecovery(
  execution: ExecutionContext,
  request: Extract<ExecutionRequest, { kind: "recover" }>,
  sink: Attachment,
  registry: RegistryLease,
): Promise<ExecutionFrame> {
  const frame = await restoreFrame(execution, request, sink, registry);
  const retry = frame.stream.status === STREAM_STATUS.FAILED;
  if (retry) {
    // The failure's end is replaced by the retry's own, whichever way it continues; its closing tool results were not restored.
    frame.stream.reason = null;
    frame.stream.endedAt = null;
    frame.stream.durationMs = null;
    frame.stream.outputMessageIds = frame.stream.outputMessageIds.filter((id) =>
      frame.cp.state.messages.some((message) => message.id === id));
  }
  try {
    watchLease(execution, frame);
    // restoreFrame has bound the model, which drops stored options when the provider changes.
    continueWith(frame.cp.execution!, request);
    const takenOver = takeOver(execution, request, frame.stream);
    if (frame.cp.cause === "InputCommitted" && frame.cp.execution!.phase === ExecutionPhase.BeforeTurn)
      frame.cp.execution!.handlerCursor ??= INITIAL_STREAM_CURSOR;
    const plan = planRecovery(
      frame.cp,
      execution.rows(frame, "model_attempts"),
      execution.rows(frame, "tool_executions"),
    );
    if (plan.kind === "pending-interrupt") {
      if (takenOver || request.model || request.modelOptions || request.limits || request.disabledTools || request.context !== undefined)
        await execution.commit(frame, EXECUTION_TRANSITION);
      return frame;
    }
    // The stored answer was given for the model this one replaces.
    if (request.model && frame.cp.execution!.handlerCursor?.eventId === modelHooks.select)
      frame.cp.execution!.handlerCursor = null;
    frame.stream.status = "interrupted";
    if (plan.kind === "incompatible")
      fail(ERROR_CODE.RESUME_INCOMPATIBLE, "Invalid recovery cursor");
    // Whatever a hook or a tool was asking a model was lost with the process; what runs again asks again.
    for (const attempt of execution.rows<ModelAttemptRecord>(frame, "model_attempts"))
      if (attempt.purpose === "auxiliary" && attempt.status === "running") interruptAttempt(execution, attempt);
    // Before the first commit and hook, which may abort it.
    bindSignals(execution, frame);
    // A retried attempt keeps its recorded failure; the caller's retry is the recovery decision.
    if (plan.kind === "model" && !retry) {
      // A call that failed before the process was lost keeps its stored error: only one without an outcome was interrupted.
      const error = plan.attempt.error ?? interruptAttempt(execution, plan.attempt);
      await execution.commit(frame, EXECUTION_TRANSITION);
      const decision = await execution.hook(frame, modelHooks.recover, {
        attemptId: plan.attempt.id,
        error,
      });
      if (decision?.decision !== "retry")
        fail(
          "RecoveryRequired",
          "Model retry requires an explicit recovery policy",
        );
    }
    if (plan.kind === "model") frame.cp.execution!.phase = ExecutionPhase.BeforeModel;
    if (plan.kind === "tools" && !(await recoverTools(frame, execution)))
      return frame;
    frame.stream.status = "running";
    frame.stream.error = null;
    await execution.commit(frame, "Resumed");
    return frame;
  } catch (error) {
    frame.stopHeartbeat?.();
    // model.recover suspended it: keep the suspended stream's signal mailbox, as for a run that suspends in its loop, so
    // agent.abort() and signals find it. Otherwise the failed admission drops it, after an abort that waits for that.
    if (frame.signals && !isSuspension(error)) frame.signals.accepting = false;
    await detachSignals(frame, () => execution.runtime.backend.ownership.release(frame.lease));
    throw error;
  }
}

export async function prepareResume(
  execution: ExecutionContext,
  request: Extract<ExecutionRequest, { kind: "resume" }>,
  sink: Attachment,
  registry: RegistryLease,
): Promise<ExecutionFrame> {
  let existing: Promise<ExecutionFrame> | undefined;
  // A failed admission leaves the interrupt pending, so the next caller re-validates.
  while ((existing = execution.resumeAdmissions.get(request.interruptId)))
    if (await existing.then(() => true, () => false))
      fail("AlreadyResumed", "Another response was already committed");
  const pending = prepareResumeFrame(execution, request, sink, registry);
  execution.resumeAdmissions.set(request.interruptId, pending);
  try {
    return await pending;
  } finally {
    if (execution.resumeAdmissions.get(request.interruptId) === pending)
      execution.resumeAdmissions.delete(request.interruptId);
  }
}

async function prepareResumeFrame(
  execution: ExecutionContext,
  request: Extract<ExecutionRequest, { kind: "resume" }>,
  sink: Attachment,
  registry: RegistryLease,
): Promise<ExecutionFrame> {
  await validateResume(
    execution.runtime.backend,
    registry,
    request.threadId,
    request.interruptId,
    request.value,
    // A rejected answer's stream.error then names the stream it targeted.
    (interrupt) => sink.setId(interrupt.streamId),
  );
  const head = await execution.runtime.backend.threads.get(request.threadId);
  if (!head) fail("ThreadNotFound", "Thread not found");
  const stored = (await execution.runtime.backend.checkpoints.get(
    head.currentCheckpointId,
  ))!;
  if (
    !stored.execution ||
    stored.execution.pendingInterruptId !== request.interruptId
  )
    fail("InvalidTransition", "Thread is not waiting for this interruption");
  validateManifest(stored.execution.registryManifest, registry, request.model);
  checkToolContexts(registry.list("tool"), request.context ?? stored.execution.context);
  checkOutput(stored.execution, request);
  const leaseSentAt = Date.now();
  const lease = await execution.runtime.backend.ownership.acquire({
    threadId: request.threadId,
    ownerToken: execution.ids.next("owner"),
    ttlMs: LEASE_TTL_MS,
  });
  try {
    const { interrupt, decision, value } = await validateResume(
      execution.runtime.backend,
      registry,
      request.threadId,
      request.interruptId,
      request.value,
    );
    const cp = structuredClone(stored),
      records = await loadRecords(execution, request.threadId, interrupt.streamId);
    if (interrupt.kind !== "tool-result") {
      const eventId = cp.execution?.handlerCursor?.eventId;
      if (!eventId) fail(ERROR_CODE.RESUME_INCOMPATIBLE, "Missing continuation cursor");
      try {
        validateDecision(eventId, decision);
      } catch {
        invalid(DATA_TARGET.RESPONSE, [RESOLVED_DECISION_ISSUE + eventId], {
          interruption: interrupt.definitionId,
        });
      }
    }
    const stream = (
      records.get("streams:" + interrupt.streamId) as { data: StreamRecord }
    ).data;
    let waitingTool: ToolExecutionRecord | undefined;
    if (interrupt.actionRef?.toolExecutionId) {
      const tool = execution
        .rows<ToolExecutionRecord>(
          { records } as ExecutionFrame,
          "tool_executions",
        )
        .find((t) => t.id === interrupt.actionRef!.toolExecutionId);
      if (
        !tool ||
        canonicalJson(tool.arguments) !== interrupt.actionRef.argumentsDigest
      )
        fail(ERROR_CODE.RESUME_INCOMPATIBLE, "Pending operation payload changed");
      waitingTool = tool;
    }
    const frame = createFrame(execution, {
      request,
      sink,
      registry,
      lease,
      leaseSentAt,
      cp,
      storedMessages: cp.state.messages,
      stream,
      records,
      admitted: true,
    });
    const position = cp.execution!,
      cursor = position.handlerCursor;
    bindExecutionModel(
      registry,
      position,
      frame.request.adapter,
      request.model,
    );
    continueWith(position, request);
    let resolved = decision;
    if (interrupt.kind === "tool-result") {
      if (!waitingTool || waitingTool.status !== "suspended")
        fail(ERROR_CODE.RESUME_INCOMPATIBLE, "Tool is not waiting for a response");
      waitingTool.response = { interruptId: interrupt.id, value: value! };
      waitingTool.status = "resuming";
      position.handlerCursor = null;
      position.phase = ExecutionPhase.BeforeTool;
    } else {
      if (!cursor) fail(ERROR_CODE.RESUME_INCOMPATIBLE, "Missing continuation cursor");
      const previous = cursor.decisions.at(-2) as ControlDecision | undefined;
      resolved =
        isTerminalDecision(previous) ? previous! : decision;
      cursor.decisions = [
        ...cursor.decisions.slice(0, -1),
        resolved as unknown as JsonValue,
      ];
      position.phase = phaseForEvent(cursor.eventId);
    }
    position.pendingInterruptId = null;
    if (request.model) {
      position.registryManifest = position.registryManifest.filter(
        (r) => r.kind !== "provider",
      );
      const provider = registry.values.find(
        (r) => r.kind === "provider" && r.id === request.model!.providerId,
      );
      // A direct adapter (a standalone Agent's) carries its own provider.
      if (!provider && !frame.request.adapter)
        fail("MissingProvider", "Override model provider missing");
      if (provider)
        position.registryManifest = [
          ...position.registryManifest,
          {
            pluginId: provider.pluginId,
            kind: provider.kind,
            id: provider.id,
            version: provider.version,
            requiredForContinuation: true,
          },
        ];
    }
    stream.status = "running";
    takeOver(execution, request, stream);
    execution.put(frame, "interrupts", {
      ...interrupt,
      status: "resolved",
      response: request.value,
      resolvedDecision: resolved as unknown as JsonValue,
      resolvedAt: execution.clock.now(),
      revision: cp.revision + 1,
    });
    sink.setId(stream.id);
    await execution.commit(frame, "Resumed");
    return frame;
  } catch (error) {
    await execution.runtime.backend.ownership.release(lease);
    throw error;
  }
}
