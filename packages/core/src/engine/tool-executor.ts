import { ExecutionPhase } from "../state/schema.js";
import { tool as toolHooks } from "../events/type.js";
import { ToolMessage, type MessageData } from "../messages/message.js";
import {
  completion,
  normalizeToolOutput,
  type Tool,
  type ToolCompletion,
  type ToolOutput,
  type ToolExecutionContext,
} from "../tools/tool.js";
import type { ExecutionFrame } from "./frame.js";
import type { LoopContext } from "../loop.js";
import { type ToolPreparation } from "../events/type.js";
import { MessageCodec } from "../messages/codec.js";
import { immutable, type JsonValue } from "../helpers/json.js";
import {
  STOP_REASON,
  STREAM_STATUS,
  type ToolExecutionRecord,
} from "../trace/records.js";
import { BeavoryError, errorInfo, type ErrorInfo } from "../errors.js";
import { isTransportFailure } from "../helpers/transport-failure.js";
import { abortable, checkCancelled } from "./abort.js";
import { isSuspension } from "./interrupt.js";
import { ToolSuspension } from "../tools/suspension.js";
import { waitForTool, suspendWaitingTool } from "./tool-suspension.js";
import { trialOf, trialTool } from "./trial.js";

const EXECUTION_TRANSITION = "ExecutionTransition";

const ERROR_CODE = {
  CANCELLED: "Cancelled",
  RECOVERY_REQUIRED: "RecoveryRequired",
} as const;

function interruptedTool(): BeavoryError {
  return new BeavoryError(
    ERROR_CODE.RECOVERY_REQUIRED,
    "In-flight tool cancellation has unknown external outcome",
  );
}

async function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await abortable(
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, delayMs);
      }),
      signal,
      interruptedTool,
    );
  } finally {
    clearTimeout(timer);
  }
}

const checked = new WeakSet<ToolSuspension>();

/** Waits for the promise, or returns as soon as the signal aborts, so a slow progress handler cannot hold up an abort. */
function untilAborted(work: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  let onAbort!: () => void;
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

export async function executeTool(
  tool: Tool,
  input: unknown,
  context: ToolExecutionContext,
  response?: { value: JsonValue },
): Promise<ToolCompletion> {
  if (context.signal.aborted)
    throw new BeavoryError(ERROR_CODE.CANCELLED, "Tool cancelled before dispatch");
  const retry = response ? undefined : tool.retry;
  for (let retries = 0; ; retries++) {
    try {
      return await abortable(
        response
          ? tool.resume
            ? tool.resume(response.value, input, context)
            : tool.checkResult(response.value).then((value) => completion(value))
          : tool.execute(input, context),
        context.signal,
        interruptedTool,
      );
    } catch (error) {
      const info = errorInfo(error, { source: "tool", toolName: tool.name });
      if (
        !retry ||
        retries >= retry.maxRetries ||
        context.signal.aborted ||
        mustPropagateToolFailure(info) ||
        !isTransportFailure(error)
      ) throw error;
    }
    if (retry.delayMs) await waitForRetry(retry.delayMs, context.signal);
    if (context.signal.aborted) throw interruptedTool();
  }
}

function pendingTools(
  frame: ExecutionFrame,
  context: LoopContext,
): ToolExecutionRecord[] {
  const records = context.rows<ToolExecutionRecord>(frame, "tool_executions");
  return frame.cp.execution!.pendingToolExecutionIds.map(
    (id) => records.find((record) => record.id === id)!,
  );
}

function mustPropagateToolFailure(info: ErrorInfo): boolean {
  return (
    [
      "StorageUnavailable",
      "CommitConflict",
      "OwnershipLost",
      "PluginError",
      ERROR_CODE.RECOVERY_REQUIRED,
    ].includes(info.code) ||
    ["plugin", "storage", "provider"].includes(info.source)
  );
}

const TOOL_DISABLED = "Tool is disabled";

function toolFailure(record: ToolExecutionRecord, error: unknown): ToolMessage {
  const info = errorInfo(error);
  if (isSuspension(error) || mustPropagateToolFailure(info)) throw error;
  record.status = "failed";
  record.error = errorInfo(error, {
    source: "tool",
    toolName: record.toolName,
  });
  return new ToolMessage("Tool failed: " + record.error.message);
}

function saveResult(
  record: ToolExecutionRecord,
  message: ToolMessage,
  context: LoopContext,
  output: JsonValue | null = null,
): void {
  record.output = output;
  record.result = MessageCodec.encode(
    normalizeToolOutput(message, record.toolCallId),
  );
  record.endedAt ??= context.clock.now();
  record.durationMs = record.startedAt
    ? Date.parse(record.endedAt) - Date.parse(record.startedAt)
    : null;
}

// Only this sequential boundary publishes messages and runs result transforms.
async function publishResults(
  frame: ExecutionFrame,
  context: LoopContext,
): Promise<void> {
  for (const record of pendingTools(frame, context)) {
    if (!record.result) break;
    let message: MessageData = record.result;
    if (!record.resultMessageId) {
      const transformed = await context.hook(
        frame,
        toolHooks.result,
        message,
        record.id,
      );
      message = MessageCodec.encode(
        transformed instanceof ToolMessage
          ? normalizeToolOutput(transformed, record.toolCallId)
          : MessageCodec.decode(transformed),
      );
      if (message.role !== "tool" || message.toolCallId !== record.toolCallId)
        throw new BeavoryError(
          "InvalidMessage",
          "Tool result transform changed role/correlation",
        );
      record.result = message;
      record.resultMessageId = message.id;
    }
    if (frame.cp.state.messages.some((existing) => existing.id === message.id))
      throw new BeavoryError(
        "InvalidMessage",
        "Tool result ID already belongs to another message",
      );
    // In the message's own commit: a recovery never finds a published result still pending.
    await context.appendMessage(frame, await context.prepareMessage(frame, message), () => {
      const position = frame.cp.execution!;
      position.pendingToolExecutionIds = position.pendingToolExecutionIds.filter((id) => id !== record.id);
      position.phase = position.pendingToolExecutionIds.length ? ExecutionPhase.BeforeTool : ExecutionPhase.TurnBoundary;
    });
    await context.hook(
      frame,
      toolHooks.end,
      {
        toolExecutionId: record.id,
        toolCallId: record.toolCallId,
        toolName: record.toolName,
        result: message,
        output: record.output,
        status: record.status,
        error: record.error,
        startedAt: record.startedAt,
        endedAt: record.endedAt,
      },
      record.id,
    );
  }
}

export async function callTools(
  frame: ExecutionFrame,
  context: LoopContext,
): Promise<void> {
  await publishResults(frame, context);
  await suspendWaitingTool(frame, context);
  const position = frame.cp.execution!;
  const prepared: {
    record: ToolExecutionRecord;
    tool: Tool;
    input: unknown;
  }[] = [];
  const remaining =
    position.budgets.limits.maxToolCalls - position.budgets.toolCalls;
  let fresh = 0;
  for (const record of pendingTools(frame, context)) {
    if (record.result) continue;
    if (record.status === "suspended") break;
    if (!record.response && fresh >= remaining) break;
    // A decided call keeps its decision: it may have run already.
    if (!record.policyDecision && position.disabledTools?.includes(record.toolName)) {
      record.policyDecision = { decision: "denied", reason: TOOL_DISABLED };
      record.status = "denied";
      saveResult(record, new ToolMessage(TOOL_DISABLED), context);
      continue;
    }
    const tool = frame.registry.find<Tool>("tool", record.toolName);
    try {
      if (!tool)
        throw new BeavoryError("UnknownTool", "No registered tool executor");
      const saved =
        position.handlerCursor?.eventId === toolHooks.before &&
          (position.handlerCursor.payload as unknown as ToolPreparation)
            .toolExecutionId === record.id
          ? (position.handlerCursor.payload as unknown as ToolPreparation)
          : null;
      const payload: ToolPreparation =
        saved ??
        (record.policyDecision
          ? {
            tool: {
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputJsonSchema,
            },
            toolExecutionId: record.id,
            toolCallId: record.toolCallId,
            arguments: record.arguments,
          }
          : await context.hook(
            frame,
            toolHooks.prepare,
            {
              tool: {
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputJsonSchema,
              },
              toolExecutionId: record.id,
              toolCallId: record.toolCallId,
              arguments: record.arguments,
            },
            record.id,
          ));
      record.arguments = immutable(payload.arguments);
      const input = tool.inputSchema.parse(record.arguments);
      // A commit during tool.before stores the prepared arguments: a recovery must not prepare them again.
      if (!saved && !record.policyDecision)
        position.handlerCursor = {
          eventId: toolHooks.before,
          handlerId: "",
          nextIndex: 0,
          payload: immutable(payload) as unknown as JsonValue,
          decisions: [],
        };
      const decision = record.policyDecision
        ? {
          decision:
            record.policyDecision.decision === "allowed"
              ? ("allow" as const)
              : ("deny" as const),
          reason: record.policyDecision.reason,
        }
        : await context.hook(
          frame,
          toolHooks.before,
          immutable(payload),
          record.id,
        );
      if (decision?.decision === "stop") {
        await context.finish(
          frame,
          STREAM_STATUS.STOPPED,
          decision.reason ?? STOP_REASON.POLICY_STOPPED,
        );
        return;
      }
      record.policyDecision = {
        decision: decision?.decision === "deny" ? "denied" : "allowed",
        ...(decision?.decision === "deny" && decision.reason
          ? { reason: decision.reason }
          : {}),
      };
      if (decision?.decision === "deny") {
        record.status = "denied";
        saveResult(
          record,
          new ToolMessage(decision.reason ?? "Tool denied"),
          context,
        );
      } else {
        record.idempotencyKey =
          tool.recovery?.idempotencyKey(input, {
            id: record.id,
          }) ?? null;
        prepared.push({ record, tool, input });
        if (!record.response) fresh++;
      }
    } catch (error) {
      saveResult(record, toolFailure(record, error), context);
    }
  }

  let next = 0,
    end = 0,
    waiting = false;
  const failures: { error: unknown }[] = [];
  const worker = async () => {
    while (
      !failures.length &&
      !waiting &&
      next < end &&
      !frame.sink.controller.signal.aborted
    ) {
      const { record, tool, input } = prepared[next++]!;
      const continuing = !!record.response;
      let dispatched = false;
      try {
        record.status = "running";
        if (!continuing) record.startedAt = context.clock.now();
        if (!continuing) position.budgets.toolCalls++;
        position.phase = ExecutionPhase.ToolPending;
        await context.commit(frame, EXECUTION_TRANSITION);
        await context.hook(
          frame,
          toolHooks.start,
          {
            toolExecutionId: record.id,
            toolCallId: record.toolCallId,
            toolName: record.toolName,
            turnId: record.turnId,
            arguments: record.arguments,
            startedAt: record.startedAt!,
          },
          record.id,
        );
        if (frame.sink.controller.signal.aborted)
          throw new BeavoryError(ERROR_CODE.CANCELLED, "Tool cancelled before dispatch");
        let result: ToolMessage | ToolSuspension;
        let output: JsonValue | null = null;
        // Progress events go out in call order and all before tool.end; a call after the tool settled is dropped.
        let settled = false;
        let progressQueue: Promise<void> = Promise.resolve();
        try {
          dispatched = true;
          const toolContext = {
            ...context.services(frame, record.id, record.toolName),
            signal: frame.sink.controller.signal,
            ...(tool.contextSchema ? { context: tool.checkContext(position.context) } : {}),
            threadId: frame.cp.threadId,
            streamId: frame.stream.id,
            turnId: record.turnId,
            toolExecutionId: record.id,
            ...(tool.progressSchema
              ? {
                progress: (value: unknown) => {
                  if (settled) return;
                  const progress = tool.checkProgress(value);
                  progressQueue = progressQueue.then(() =>
                    context.hook(
                      frame,
                      toolHooks.progress,
                      {
                        toolExecutionId: record.id,
                        toolCallId: record.toolCallId,
                        toolName: record.toolName,
                        progress,
                      },
                      record.id,
                    ),
                  ).catch((error) => context.report(error));
                },
              }
              : {}),
            suspend: (payload?: unknown) => {
              const suspension = new ToolSuspension(tool.checkPayload(payload));
              checked.add(suspension);
              return suspension;
            },
          } as ToolExecutionContext;
          const execute = (given: ToolExecutionContext) => executeTool(tool, input, given, continuing ? record.response : undefined);
          const trial = trialOf(frame.request.signal);
          const completed = await (trial ? trialTool(trial, tool, record.arguments, toolContext, execute) : execute(toolContext)).finally(async () => {
            settled = true;
            await untilAborted(progressQueue, frame.sink.controller.signal);
          });
          if (completed instanceof ToolSuspension) {
            // A suspension built outside ctx.suspend is held to the same payload rule.
            const suspension = checked.has(completed) ? completed : new ToolSuspension(tool.checkPayload(completed.payload));
            waitForTool(frame, context, record, tool, suspension);
            waiting = true;
            await context.commit(frame, EXECUTION_TRANSITION);
            continue;
          }
          // Bind here so an incorrect explicit correlation is reported as a tool failure.
          result = normalizeToolOutput(completed.message, record.toolCallId);
          output = completed.output;
          record.status = "succeeded";
        } catch (error) {
          result = toolFailure(record, error);
          record.endedAt = context.clock.now();
        }
        saveResult(record, result, context, output);
        await context.commit(frame, EXECUTION_TRANSITION);
      } catch (error) {
        if (record.status === "running") {
          record.status = dispatched
            ? "interrupted"
            : continuing
              ? "resuming"
              : "pending";
          if (!dispatched) {
            if (!continuing) record.startedAt = null;
            if (!continuing) position.budgets.toolCalls--;
          }
        }
        failures.push({ error });
      }
    }
  };
  // Calls run in batches: consecutive shared tools together, each exclusive tool alone.
  while (
    !failures.length &&
    !waiting &&
    next < prepared.length &&
    !frame.sink.controller.signal.aborted
  ) {
    end = next + 1;
    if (!prepared[next]!.tool.exclusive)
      while (end < prepared.length && !prepared[end]!.tool.exclusive) end++;
    await Promise.all(
      Array.from(
        { length: Math.min(context.toolConcurrency, end - next) },
        worker,
      ),
    );
  }
  // A pre-dispatch cancellation must not hide an unknown in-flight outcome.
  const failure =
    failures.find((value) => errorInfo(value.error).code !== ERROR_CODE.CANCELLED) ??
    failures[0];
  if (failure) {
    frame.stream.status = "interrupted";
    // Stored with the status, so the record shows the error its outcome reports.
    frame.stream.error = errorInfo(failure.error);
    await context.commit(frame, EXECUTION_TRANSITION);
    throw failure.error;
  }
  checkCancelled(frame.sink.controller.signal);
  await publishResults(frame, context);
  await suspendWaitingTool(frame, context);
  position.phase = position.pendingToolExecutionIds.length
    ? ExecutionPhase.BeforeTool
    : ExecutionPhase.TurnBoundary;
  if (
    position.pendingToolExecutionIds.length &&
    position.budgets.toolCalls >= position.budgets.limits.maxToolCalls
  )
    await context.finish(
      frame,
      STREAM_STATUS.STOPPED,
      STOP_REASON.MAX_TOOL_CALLS,
    );
}

/** Reconcile each dispatched call; saved sibling results never execute again. */
export async function recoverTools(
  frame: ExecutionFrame,
  context: LoopContext,
): Promise<boolean> {
  const retry: ToolExecutionRecord[] = [];
  for (const record of pendingTools(frame, context)) {
    if (!record.result && (record.status === "running" || record.status === "interrupted")) {
      record.status = "interrupted";
      await context.commit(frame, EXECUTION_TRANSITION);
      const tool = frame.registry.find<Tool>("tool", record.toolName);
      const outcome =
        tool?.recovery && record.idempotencyKey
          ? await tool.recovery.reconcile({
            id: record.id,
            input: tool.inputSchema.parse(record.arguments),
            key: record.idempotencyKey,
            scope: record.scope,
          })
          : { status: "unknown" as const };
      if (outcome.status === "unknown") return false;
      if (outcome.status === "completed") {
        let message: ToolMessage;
        let output: JsonValue | null = null;
        try {
          // The reconciled result goes through outputSchema like any other.
          ({ message, output } = completion((await tool!.checkResult(outcome.output)) as ToolOutput));
          record.status = "succeeded";
        } catch (error) {
          message = toolFailure(record, error);
          record.endedAt = context.clock.now();
        }
        saveResult(record, message, context, output);
        await context.commit(frame, EXECUTION_TRANSITION);
      } else retry.push(record);
    }
  }
  for (const record of retry) {
    record.status = "pending";
    if (!record.response) frame.cp.execution!.budgets.toolCalls--;
  }
  // The loop publishes the stored results, so a hook that throws there ends the execution like in any run.
  frame.cp.execution!.phase = ExecutionPhase.BeforeTool;
  return true;
}
