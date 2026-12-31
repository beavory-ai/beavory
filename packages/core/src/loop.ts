import { trialModel, trialOf } from "./engine/trial.js";
import { ExecutionPhase } from "./state/schema.js";
import {
  turn as turnHooks,
  model as modelHooks,
  context as contextHooks,
  stream as streamHooks,
} from "./events/type.js";
import type { ExecutionFrame } from "./engine/frame.js";
import { BeavoryError, errorInfo, fail } from "./errors.js";
import { immutable, type Clock, type IdGenerator } from "./helpers/json.js";

import type { AnyEvent, PayloadOf, ResultOf } from "./events/definition.js";
import { withWellFormedText, type MessageData } from "./messages/message.js";
import type { ModelResponse, ToolDescription } from "./models/contract.js";
import type { CheckpointCause, RecordEntry } from "./state/schema.js";
import {
  createModelAttempt,
  STOP_REASON,
  STREAM_STATUS,
  type ModelAttemptRecord,
  type ToolExecutionRecord,
  type TurnRecord,
} from "./trace/records.js";
import { aggregateUsage } from "./trace/usage.js";
import { buildContext } from "./engine/context.js";
import { applySignals, signalMessages } from "./engine/signal-delivery.js";
import { callTools } from "./engine/tool-executor.js";
import {
  providerCall,
  bindExecutionModel,
  streamModel,
} from "./models/stream.js";
import { mergeModelOptions } from "./models/options.js";
import { providerRequest } from "./engine/provider-request.js";
import { outputFormat } from "./engine/output.js";
import { canonicalJson } from "./state/commit.js";
import { observeParts } from "./engine/model-parts.js";
import type { TrackedServices } from "./engine/tracked-effects.js";

const EXECUTION_TRANSITION = "ExecutionTransition";

export type LoopContext = {
  toolConcurrency: number;
  ids: IdGenerator;
  clock: Clock;
  hook<D extends AnyEvent>(
    frame: ExecutionFrame,
    definition: D,
    payload: PayloadOf<D>,
    toolExecutionId?: string,
  ): Promise<ResultOf<D>>;
  put(
    frame: ExecutionFrame,
    kind: RecordEntry["kind"],
    data: RecordEntry["data"],
  ): void;
  rows<T>(frame: ExecutionFrame, kind: RecordEntry["kind"]): T[];
  commit(
    frame: ExecutionFrame,
    cause: CheckpointCause,
    change?: () => void,
  ): Promise<void>;
  prepareMessage(
    frame: ExecutionFrame,
    message: MessageData,
  ): Promise<MessageData>;
  updateUsage(frame: ExecutionFrame): Promise<void>;
  appendMessage(frame: ExecutionFrame, message: MessageData, change?: () => void): Promise<void>;
  /** Pass toolName only for the tool's own call, so its effect errors fail that tool. */
  services(
    frame: ExecutionFrame,
    toolExecutionId?: string,
    toolName?: string,
  ): TrackedServices;
  /** Report a failure that cannot reach the execution, such as detached notifications. */
  report(error: unknown): void;
  finish(
    frame: ExecutionFrame,
    status: "completed" | "stopped",
    reason: string | null,
  ): Promise<void>;
};

// Shared by new input, resume and recovery; checkpoints retain the next phase.
export async function loop(
  frame: ExecutionFrame,
  context: LoopContext,
  initialInput?: readonly MessageData[],
): Promise<void> {
  while (true) {
    if (frame.sink.controller.signal.aborted)
      throw new BeavoryError("Cancelled", "Execution cancelled");
    const position = frame.cp.execution!;
    const cursor = position.handlerCursor;
    if (cursor?.eventId === streamHooks.before) {
      const start = frame.cp.state.messages.findIndex((message) => message.id === frame.stream.triggerMessageId);
      const payload = cursor.payload !== null
        ? cursor.payload as unknown as PayloadOf<typeof streamHooks.before>
        : {
          input: initialInput ?? frame.signals?.transientInput ??
            (start < 0 ? [] : frame.cp.state.messages.slice(start))
        };
      const result = await context.hook(frame, streamHooks.before, payload);
      if (result?.decision === "stop") {
        await context.finish(
          frame,
          STREAM_STATUS.STOPPED,
          result.reason ?? STOP_REASON.POLICY_STOPPED,
        );
        return;
      }
    }
    if (position.phase === ExecutionPhase.BeforeTurn) {
      if (position.budgets.turns >= position.budgets.limits.maxTurns) {
        await context.finish(frame, STREAM_STATUS.STOPPED, STOP_REASON.MAX_TURNS);
        return;
      }
      frame.turnStartedAt = performance.now();
      const turn: TurnRecord = {
        // A retry holds the record of the turn that failed before its model call.
        id: context.rows<TurnRecord>(frame, "turns").find((t) => t.index === position.budgets.turns)?.id ?? context.ids.next("turn"),
        streamId: frame.stream.id,
        scope: frame.cp.state.scope,
        index: position.budgets.turns++,
        contextRevision: frame.cp.revision,
        assistantMessageId: null,
        status: "running",
        reason: null,
        startedAt: context.clock.now(),
        endedAt: null,
        durationMs: null,
        error: null,
        usage: aggregateUsage([]),
      };
      context.put(frame, "turns", turn);
      position.turnId = turn.id;
      position.handlerCursor = null;
      position.phase = ExecutionPhase.BeforeModel;
      await context.hook(frame, turnHooks.start, {
        turnId: turn.id,
        index: turn.index,
        startedAt: turn.startedAt,
      });
      continue;
    }
    if (position.phase === ExecutionPhase.BeforeModel) {
      if (!(await callModel(frame, context))) return;
      continue;
    }
    if (position.phase === ExecutionPhase.BeforeTool) {
      await callTools(frame, context);
      if (frame.stream.endedAt) return;
      continue;
    }
    if (position.phase === ExecutionPhase.TurnBoundary) {
      const turn = context
        .rows<TurnRecord>(frame, "turns")
        .find((t) => t.id === position.turnId)!;
      // A resumed turn.decision suspension re-enters an already completed turn.
      if (turn.status === "running") {
        turn.status = "completed";
        turn.endedAt = context.clock.now();
        turn.durationMs =
          frame.turnStartedAt === undefined
            ? null
            : Math.max(0, performance.now() - frame.turnStartedAt);
        await context.hook(frame, turnHooks.end, {
          turnId: turn.id,
          usage: turn.usage,
          startedAt: turn.startedAt,
          endedAt: turn.endedAt,
        });
      }
      const hadTools = !!frame.cp.state.messages
        .find((m) => m.id === turn.assistantMessageId)
        ?.content.some((p) => p.type === "tool-call");
      const decision = await context.hook(frame, turnHooks.decision, {
        turnId: turn.id,
        hadTools,
      });
      if (decision?.decision === "stop") {
        await context.finish(
          frame,
          STREAM_STATUS.STOPPED,
          decision.reason ?? STOP_REASON.POLICY_STOPPED,
        );
        return;
      }
      if (!hadTools && decision?.decision !== "continue") {
        await context.finish(frame, STREAM_STATUS.COMPLETED, null);
        if (frame.stream.endedAt) return;
      }
      position.phase = ExecutionPhase.BeforeTurn;
      continue;
    }
    fail("RecoveryRequired", "Execution is at a pending operation boundary");
  }
}
async function callModel(
  frame: ExecutionFrame,
  context: LoopContext,
): Promise<boolean> {
  const position = frame.cp.execution!,
    budgets = position.budgets;
  if (budgets.modelAttempts >= budgets.limits.maxModelAttempts) {
    await context.finish(
      frame,
      STREAM_STATUS.STOPPED,
      STOP_REASON.MAX_MODEL_ATTEMPTS,
    );
    return false;
  }
  const selection = await context.hook(frame, modelHooks.select, {
    model: position.model,
  });
  const adapter = bindExecutionModel(
    frame.registry,
    position,
    frame.request.adapter,
    selection?.decision === "select" ? selection.model : undefined,
  );
  const modelOptions = mergeModelOptions(adapter.options, position.modelOptions);
  if (modelOptions) position.modelOptions = modelOptions;
  const tools = frame.registry.list("tool").filter(({ name }) => !position.disabledTools?.includes(name)),
    descriptions: ToolDescription[] = tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputJsonSchema,
    }));
  await applySignals(frame, context);
  let request = buildContext(
    frame.cp,
    position.baseInstructions,
    descriptions,
    position.model,
  );
  request = { ...request, messages: signalMessages(frame) };
  if (position.modelOptions)
    request = { ...request, options: position.modelOptions };
  const output = position.output ? outputFormat(position.output) : undefined;
  if (output) request = { ...request, output };
  request = await context.hook(frame, contextHooks.prepare, request);
  if (
    request.tools.some(
      (description) => !tools.some((tool) => tool.name === description.name),
    )
  )
    fail("UnknownTool", "Context includes an unregistered or disabled tool");
  if (
    request.model.providerId !== position.model.providerId ||
    request.model.modelId !== position.model.modelId ||
    request.model.connectionId !== position.model.connectionId
  )
    fail(
      "ModelContextIncompatible",
      "Request transform must not bypass ModelSelect",
    );
  if (canonicalJson(request.output ?? null) !== canonicalJson(output ?? null))
    fail("ModelContextIncompatible", "Request transform must not change structured output");
  providerCall(position.model, () => adapter.validate(request));
  const attempt = createModelAttempt(
    context,
    frame.cp,
    position.model,
    "primary",
  );
  const priorAttempts = context
    .rows<ModelAttemptRecord>(frame, "model_attempts")
    .filter((a) => a.turnId === position.turnId && a.purpose === "primary");
  if (priorAttempts.length) {
    attempt.callId = priorAttempts.find((a) => a.attemptIndex === 0)?.callId ?? attempt.callId;
    attempt.attemptIndex = priorAttempts.length;
  }
  context.put(frame, "model_attempts", attempt);
  budgets.modelAttempts++;
  position.phase = ExecutionPhase.ModelPending;
  position.handlerCursor = null;
  await context.commit(frame, EXECUTION_TRANSITION);
  await context.hook(frame, modelHooks.start, {
    attemptId: attempt.id,
    startedAt: attempt.startedAt,
    model: position.model,
    request: immutable(request),
    purpose: attempt.purpose,
    turnId: attempt.turnId,
    parentToolExecutionId: attempt.parentToolExecutionId,
  });
  const attemptStartedAt = performance.now();
  let response: ModelResponse | undefined;
  try {
    const trial = trialOf(frame.request.signal);
    for await (const chunk of streamModel(
      trial ? trialModel(trial, adapter) : adapter,
      immutable(request),
      {
        signal: frame.sink.controller.signal,
        now: () => context.clock.now(),
        prepareRequest: providerRequest(context, frame, request.model, attempt),
      },
      observeParts(context, frame, attempt, attemptStartedAt),
    )) {
      if (chunk.type === "usage") {
        attempt.usage = chunk.usage;
        await context.hook(frame, modelHooks.usage, {
          attemptId: attempt.id,
          usage: chunk.usage,
          purpose: attempt.purpose,
        });
      }
      if (chunk.type === "response") response = chunk.response;
    }
    if (!response)
      fail("ProviderError", "Model stream ended without complete response");
    const attemptMessageId = response.message.id;
    response = await context.hook(frame, modelHooks.response, response);
    if (response.message.id !== attemptMessageId)
      fail(
        "InvalidMessage",
        "Model response transform changed message identity",
      );
    if (response.message.role !== "assistant")
      fail("InvalidMessage", "Model response must be assistant");
    const complete = response;
    const message = await context.prepareMessage(
      frame,
      withWellFormedText(complete.message),
    );
    const turn = context
      .rows<TurnRecord>(frame, "turns")
      .find((t) => t.id === position.turnId)!;
    const pending: ToolExecutionRecord[] = [];
    for (const part of message.content)
      if (part.type === "tool-call")
        pending.push({
          id: context.ids.next("tool"),
          turnId: turn.id,
          streamId: frame.stream.id,
          scope: frame.cp.state.scope,
          toolCallId: part.toolCallId,
          parentToolExecutionId: null,
          toolName: part.toolName,
          arguments: part.arguments,
          policyDecision: null,
          status: "pending",
          startedAt: null,
          endedAt: null,
          durationMs: null,
          resultMessageId: null,
          result: null,
          output: null,
          error: null,
          idempotencyKey: null,
        });
    const endedAt = context.clock.now();
    await context.appendMessage(frame, message, () => {
      attempt.usage = complete.usage ?? attempt.usage;
      attempt.status = "succeeded";
      attempt.endedAt = endedAt;
      attempt.durationMs = Math.max(0, performance.now() - attemptStartedAt);
      attempt.finishReason = complete.finishReason ?? null;
      attempt.providerRequestId = complete.providerRequestId ?? null;
      attempt.responseMessageId = message.id;
      turn.assistantMessageId = message.id;
      for (const record of pending) context.put(frame, "tool_executions", record);
      position.pendingToolExecutionIds = pending.map((t) => t.id);
      position.phase = pending.length ? ExecutionPhase.BeforeTool : ExecutionPhase.TurnBoundary;
    });
    await context.hook(frame, modelHooks.end, {
      attemptId: attempt.id,
      response,
      purpose: attempt.purpose,
      startedAt: attempt.startedAt,
      endedAt,
    });
    return true;
  } catch (error) {
    if (attempt.status === "succeeded") throw error;
    attempt.status = frame.sink.controller.signal.aborted
      ? "cancelled"
      : "failed";
    attempt.error = errorInfo(error);
    attempt.endedAt = context.clock.now();
    attempt.durationMs = Math.max(0, performance.now() - attemptStartedAt);
    await context.commit(frame, EXECUTION_TRANSITION);
    await context.hook(frame, modelHooks.error, {
      attemptId: attempt.id,
      error: attempt.error,
      purpose: attempt.purpose,
      startedAt: attempt.startedAt,
      endedAt: attempt.endedAt,
    });
    const recovery = await context.hook(frame, modelHooks.recover, {
      attemptId: attempt.id,
      error: attempt.error,
    });
    if (
      recovery?.decision === "retry" &&
      !frame.sink.controller.signal.aborted
    ) {
      frame.cp.execution!.phase = ExecutionPhase.BeforeModel;
      await context.commit(frame, EXECUTION_TRANSITION);
      return true;
    }
    throw error;
  }
}
