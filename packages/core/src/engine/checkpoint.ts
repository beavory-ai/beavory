import { recordStep } from "./run-recorder.js";
import { ExecutionPhase } from "../state/schema.js";
import {
  checkpoint as checkpointHooks,
  message as messageHooks,
  stream as streamHooks,
  tool as toolHooks,
  turn as turnHooks,
} from "../events/type.js";
import { fail, type ErrorInfo } from "../errors.js";
import { immutable, type JsonValue } from "../helpers/json.js";
import { DATA_TARGET, invalid } from "../helpers/schema-data.js";
import { freezeSnapshot, jsonSnapshots } from "../helpers/json-snapshot.js";
import { MessageCodec } from "../messages/codec.js";
import { ToolMessage, type MessageData } from "../messages/message.js";
import { checkedBatch, CommitCoordinator, historyChange, openToolCalls, validateMessageHistory } from "../state/commit.js";
import type {
  Checkpoint,
  CheckpointCause,
  RecordEntry,
} from "../state/schema.js";
import type { CommitBatch } from "../state/storage-ports.js";
import type {
  ModelAttemptRecord,
  ToolExecutionRecord,
  TurnRecord,
} from "../trace/records.js";
import { aggregateUsage } from "../trace/usage.js";
import {
  sampleActiveTime,
  type ExecutionContext,
  type ExecutionFrame,
} from "./frame.js";
import { closeSignals } from "./signal-delivery.js";
import { streamOutcome } from "./outcome.js";
import { finalText, outputRepairMessage, parseFinalOutput } from "./output.js";

export function put(
  frame: ExecutionFrame,
  kind: RecordEntry["kind"],
  data: any,
): void {
  frame.records.set(kind + ":" + data.id, {
    kind,
    id: data.id,
    threadId: frame.cp.threadId,
    data,
  } as RecordEntry);
}

export function rows<T>(frame: ExecutionFrame, kind: RecordEntry["kind"]): T[] {
  return [...frame.records.values()]
    .filter((r) => r.kind === kind)
    .map((r) => r.data as T);
}

export async function updateUsage(
  execution: ExecutionContext,
  frame: ExecutionFrame,
): Promise<void> {
  const attempts = execution.rows<ModelAttemptRecord>(frame, "model_attempts")
    .filter((attempt) => attempt.streamId === frame.stream.id);
  frame.stream.directUsage = aggregateUsage(attempts);
  const turn = frame.records.get("turns:" + frame.cp.execution?.turnId)
    ?.data as TurnRecord | undefined;
  if (turn)
    turn.usage = aggregateUsage(attempts.filter((a) => a.turnId === turn.id));
}

export async function commit(
  execution: ExecutionContext,
  frame: ExecutionFrame,
  cause: CheckpointCause,
  change?: () => void,
): Promise<void> {
  const queued = (frame.commitQueue ?? Promise.resolve()).then(() =>
    commitNow(execution, frame, cause, change),
  );
  frame.commitQueue = queued.catch(() => { });
  return queued;
}

/**
 * Whether this commit is stored. A runtime that does not store its steps still stores what a resume reads: the suspension
 * and a signal that joins it before the execution lets go of the Thread; then the answer and the end.
 */
function isStored(execution: ExecutionContext, frame: ExecutionFrame, cause: CheckpointCause): boolean {
  return execution.runtime.storesSteps !== false || !!frame.cp.execution?.pendingInterruptId ||
    (frame.stored.records.size > 0 && (cause === "Resumed" || cause === "Terminal"));
}

async function commitNow(
  execution: ExecutionContext,
  frame: ExecutionFrame,
  cause: CheckpointCause,
  change?: () => void,
): Promise<void> {
  change?.();
  await execution.updateUsage(frame);
  sampleActiveTime(frame, cause === "Suspended");
  const cp: Checkpoint = {
    ...frame.cp,
    id: execution.ids.next("checkpoint"),
    parentCheckpointId: frame.cp.id,
    revision: frame.cp.revision + 1,
    createdAt: execution.clock.now(),
    cause,
    state: freezeSnapshot({ ...frame.cp.state, pluginStates: frame.state.snapshots() }, true),
  };
  if (cause === "Suspended" && cp.execution?.pendingInterruptId) {
    const record = frame.records.get(
      "interrupts:" + cp.execution.pendingInterruptId,
    )!;
    if (record.kind === "interrupts") {
      record.data.checkpointId = cp.id;
      record.data.revision = cp.revision;
    }
  }
  // Execution producers mutate records in place, including after their first commit.
  const versions = new Map<string, string>();
  for (const [key, record] of frame.records) versions.set(key, JSON.stringify(record));
  const { messages, ...state } = cp.state;
  const batchSince = (step: ExecutionFrame["lastStep"]): CommitBatch => ({
    commitId: execution.ids.next("commit"),
    threadId: cp.threadId,
    expectedRevision: frame.cp.revision,
    checkpoint: { ...cp, state },
    messages: historyChange(step.messages, messages, cause),
    records: [...frame.records].flatMap(([key, record]) => step.records.get(key) === versions.get(key) ? [] : [record]),
  });
  const stored = isStored(execution, frame, cause);
  // Checked as the step it is, so bad data fails with the same error whether or not the steps before it were stored.
  if (!stored || frame.lastStep !== frame.stored) checkedBatch(batchSince(frame.lastStep));
  if (!stored) {
    const before = frame.lastStep.records;
    frame.lastStep = { messages, records: versions };
    recordStep(execution, frame, before, versions);
    return;
  }
  await new CommitCoordinator(execution.runtime.backend).commit(batchSince(frame.stored), frame.lease);
  // Frozen native descendants still need copy isolation when they are not proven JSON.
  frame.cp = {
    ...(jsonSnapshots.has(cp.state) ? cp : structuredClone(cp)),
    execution: frame.cp.execution,
  };
  const before = frame.lastStep.records;
  frame.stored = frame.lastStep = { messages: frame.cp.state.messages, records: versions };
  recordStep(execution, frame, before, versions);
  await execution.hook(frame, checkpointHooks.committed, {
    checkpointId: cp.id,
    revision: cp.revision,
  });
}

export async function prepareMessage(
  execution: ExecutionContext,
  frame: ExecutionFrame,
  message: MessageData,
): Promise<MessageData> {
  const value = await execution.hook(
    frame,
    messageHooks.prepare,
    immutable(message),
  );
  if (
    value.id !== message.id ||
    value.role !== message.role ||
    value.toolCallId !== message.toolCallId
  )
    fail(
      "InvalidMessage",
      "Message transform changed identity/role/correlation",
    );
  const validated = MessageCodec.encode(MessageCodec.decode(value));
  return validated;
}

export async function appendMessage(
  execution: ExecutionContext,
  frame: ExecutionFrame,
  value: MessageData,
  change?: () => void,
): Promise<void> {
  await execution.commit(frame, "MessageCommitted", () => {
    const messages = [...frame.cp.state.messages, value];
    validateMessageHistory(messages, "MessageCommitted");
    change?.();
    frame.cp.state = { ...frame.cp.state, messages };
    if (value.role === "assistant" || value.role === "tool")
      frame.stream.outputMessageIds = [...frame.stream.outputMessageIds, value.id];
  });
  await execution.hook(frame, messageHooks.committed, {
    message: value,
    checkpointId: frame.cp.id,
  });
}

export async function finish(
  execution: ExecutionContext,
  frame: ExecutionFrame,
  status: "completed" | "stopped" | "failed" | "cancelled",
  reason: string | null,
  error: ErrorInfo | null = null,
): Promise<void> {
  const schema = status === "completed" ? frame.request.outputSchema : undefined;
  let output: JsonValue = null;
  let issues: string[] | undefined;
  let invalidSchema: unknown;
  if (schema) {
    try {
      const parsed = parseFinalOutput(schema, finalText(frame.cp.state.messages.filter((message) =>
        frame.stream.outputMessageIds.includes(message.id))), frame.cp.execution!.output!.wrapped);
      if ("issues" in parsed) issues = parsed.issues;
      else output = parsed.output;
    } catch (failure) {
      invalidSchema = failure;
    }
  }
  // Checked before signals close: a repair turn continues the execution, and a pending signal rides along with it.
  if (issues && (await repairOutput(execution, frame, issues))) return;
  if (!(await closeSignals(frame, status === "completed"))) {
    frame.cp.execution!.phase = ExecutionPhase.BeforeTurn;
    return;
  }
  // Thrown before anything changes: it reaches the execution's catch, which ends it failed with the messages kept.
  if (invalidSchema !== undefined) throw invalidSchema;
  if (issues) invalid(DATA_TARGET.OUTPUT, issues);
  const pending = openToolCalls(frame.cp.state.messages);
  const cancelledTools: ToolExecutionRecord[] = [];
  const cancelled = status === "cancelled" && error === null;
  const tools = pending.size
    ? execution.rows<ToolExecutionRecord>(frame, "tool_executions")
    : [];
  for (const toolCallId of pending) {
    const tool = tools.find(
      (t) => t.toolCallId === toolCallId && t.streamId === frame.stream.id,
    );
    const uncertain = tool?.status === "running" || tool?.status === "interrupted";
    const text = cancelled && uncertain
      ? "Tool execution was interrupted. Its effects may already have been applied."
      : "Execution " + status;
    const result = (cancelled ? tool?.result : null) ?? MessageCodec.encode(
      new ToolMessage(text, { toolCallId }),
    );
    frame.cp.state = {
      ...frame.cp.state,
      messages: [...frame.cp.state.messages, result],
    };
    frame.stream.outputMessageIds = [
      ...frame.stream.outputMessageIds,
      result.id,
    ];
    if (tool && cancelled) {
      if (!tool.result) {
        tool.status = uncertain ? "interrupted" : "cancelled";
        tool.result = result;
        tool.endedAt ??= execution.clock.now();
        tool.durationMs = tool.startedAt
          ? Date.parse(tool.endedAt) - Date.parse(tool.startedAt)
          : null;
      }
      tool.resultMessageId = result.id;
      cancelledTools.push(tool);
    } else if (tool?.status === "pending") {
      tool.status = "cancelled";
      tool.resultMessageId = result.id;
      tool.endedAt = execution.clock.now();
    }
  }
  frame.stream.status = status;
  frame.stream.reason = reason;
  frame.stream.error = error;
  frame.stream.output = output;
  const endedAt = execution.clock.now();
  frame.stream.endedAt = endedAt;
  await execution.updateUsage(frame);
  const outcome = streamOutcome(frame, null);
  const activeTurns = execution
    .rows<TurnRecord>(frame, "turns")
    .filter((turn) => turn.status === "running");
  for (const turn of activeTurns) {
    turn.status = status;
    turn.reason = reason;
    turn.error = error;
    turn.endedAt = endedAt;
    turn.durationMs =
      frame.turnStartedAt === undefined
        ? null
        : Math.max(0, performance.now() - frame.turnStartedAt);
  }
  sampleActiveTime(frame, true);
  const timing = frame.cp.execution?.timing;
  frame.stream.durationMs = timing?.complete ? timing.completedActiveMs : null;
  const turnIds = new Set(
    execution
      .rows<TurnRecord>(frame, "turns")
      .filter((turn) => turn.streamId === frame.stream.id)
      .map((turn) => turn.id),
  );
  // Stream- and turn-owned state ends with its owner instead of riding later checkpoints.
  frame.state.discard(
    (entry) =>
      (entry.ownerType === "stream" && entry.ownerId === frame.stream.id) ||
      (entry.ownerType === "turn" && turnIds.has(entry.ownerId)),
  );
  frame.endedContext = frame.cp.execution?.context ?? null;
  frame.cp.execution = null;
  await execution.commit(frame, "Terminal");
  for (const tool of cancelledTools) {
    await execution.hook(frame, messageHooks.committed, {
      message: tool.result!,
      checkpointId: frame.cp.id,
    });
    await execution.hook(frame, toolHooks.end, {
      toolExecutionId: tool.id,
      toolCallId: tool.toolCallId,
      toolName: tool.toolName,
      result: tool.result!,
      output: tool.output,
      status: tool.status,
      error: tool.error,
      startedAt: tool.startedAt,
      endedAt: tool.endedAt,
    }, tool.id);
  }
  for (const turn of activeTurns)
    await execution.hook(frame, turnHooks.end, {
      turnId: turn.id,
      usage: turn.usage,
      startedAt: turn.startedAt,
      endedAt,
    });
  await execution.hook(frame, streamHooks.end, outcome);
}

/** Asks the model again when its answer fails the outputSchema and the budgets allow another turn. The message commits with the used retry and the next turn's phase, so a crash after it recovers into that turn. */
async function repairOutput(
  execution: ExecutionContext,
  frame: ExecutionFrame,
  issues: readonly string[],
): Promise<boolean> {
  const position = frame.cp.execution!;
  const { budgets } = position;
  if (
    // No turn ran when a plugin handled the input (input.handled): the model never wrote that answer.
    position.turnId === null ||
    budgets.outputRetries >= budgets.limits.outputRetries ||
    budgets.turns >= budgets.limits.maxTurns ||
    budgets.modelAttempts >= budgets.limits.maxModelAttempts
  )
    return false;
  const message = await execution.prepareMessage(frame, outputRepairMessage(issues));
  await execution.appendMessage(frame, message, () => {
    budgets.outputRetries++;
    position.phase = ExecutionPhase.BeforeTurn;
  });
  return true;
}
