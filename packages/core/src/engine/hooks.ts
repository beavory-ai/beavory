import { ExecutionPhase } from "../state/schema.js";
import { model as modelHooks, stream as streamHooks, tool as toolHooks, turn as turnHooks } from "../events/type.js";
import { fail } from "../errors.js";
import { checkCancelled } from "./abort.js";
import { immutable, type JsonValue } from "../helpers/json.js";
import { parsePayload } from "../helpers/schema-data.js";
import {
  type ControlDecision,
  type SuspendDecision,
} from "../events/type.js";
import type {
  AnyEvent,
  EventContext,
  PayloadOf,
  ResultOf,
} from "../events/definition.js";
import { canonicalJson } from "../state/commit.js";
import type { ToolExecutionRecord } from "../trace/records.js";
import { Suspension, type InterruptionDefinition } from "./interrupt.js";
import { phaseForEvent } from "./resume.js";
import type { ExecutionContext, ExecutionFrame } from "./frame.js";
import { streamOutcome } from "./outcome.js";

export function eventContext(
  execution: ExecutionContext,
  frame?: ExecutionFrame,
): EventContext {
  return {
    agentId: execution.agent.id,
    controllerId: execution.runtime.id,
    ...(frame
      ? {
        scope: frame.cp.state.scope,
        sessionId: frame.request.session?.id,
        streamId: frame.stream.id,
        handleId: frame.sink.stream.handleId,
        threadId: frame.cp.threadId,
        sequence: ++frame.sequence,
        timestamp: execution.clock.now(),
      }
      : {}),
  };
}

/** Track a dispatch the execution awaits, so an abort or a shutdown requested from a handler does not wait for the end. */
export function awaitedHook<T>(
  { hooksRunning }: ExecutionContext,
  frame: ExecutionFrame | undefined,
  definition: AnyEvent,
  dispatch: () => Promise<T>,
): Promise<T> {
  if (!frame?.registry.handles(definition)) return dispatch();
  return countHook(hooksRunning, frame.cp.threadId, dispatch);
}
export function countHook<T>(hooksRunning: Map<string, number>, threadId: string, dispatch: () => Promise<T>): Promise<T> {
  // Counted before dispatching: a handler's synchronous first step can already call abort().
  hooksRunning.set(threadId, (hooksRunning.get(threadId) ?? 0) + 1);
  let running: Promise<T>;
  try { running = dispatch(); } catch (error) { running = Promise.reject(error); }
  return running.finally(() => {
    const left = hooksRunning.get(threadId)! - 1;
    if (left) hooksRunning.set(threadId, left);
    else hooksRunning.delete(threadId);
  });
}

export async function hook<D extends AnyEvent>(
  execution: ExecutionContext,
  frame: ExecutionFrame,
  definition: D,
  payload: PayloadOf<D>,
  toolExecutionId?: string,
): Promise<ResultOf<D>> {
  const cursor =
    frame.cp.execution?.handlerCursor?.eventId === definition
      ? frame.cp.execution.handlerCursor
      : null;
  const decisions: JsonValue[] = cursor?.decisions.slice() ?? [];
  // Transient initial input stays in memory, including decision continuation.
  if (
    cursor &&
    definition === streamHooks.before &&
    frame.signals?.transientInput
  )
    payload = { input: frame.signals.transientInput } as PayloadOf<D>;
  const kind = execution.runtime.hooks.kind(definition);
  const mutable = kind === "transformation" || kind === "decision";
  const identity = eventContext(execution, frame);
  const position = frame.cp.execution, turnId = position?.turnId;
  const executionContext = position?.context ?? frame.endedContext ?? null;
  const handlerContext = () => ({
    ...identity,
    ...(frame.request.session ? { session: frame.request.session } : {}),
    ...(frame.request.thread ? { thread: frame.request.thread } : {}),
    ...(definition === "turn.start" ? { state: frame.state } : {}),
    ...(mutable
      ? {
        ...execution.services(frame, toolExecutionId),
        state: frame.state,
      }
      : {}),
    signal: frame.sink.controller.signal,
    context: executionContext,
    turnId,
    streamId: frame.stream.id,
    threadId: frame.cp.threadId,
    startIndex: cursor?.nextIndex ?? 0,
    initialDecision: decisions.at(-1) ?? undefined,
    allowedHandlerIds: position?.registryManifest
      .filter((r) => r.kind === "handler")
      .map((r) => r.id),
    suspend:
      kind === "decision"
        ? (
          def: InterruptionDefinition,
          data?: unknown,
        ): SuspendDecision => {
          phaseForEvent(definition);
          const binding = frame.registry.find<{
            definition: InterruptionDefinition;
            pluginId: string;
          }>("interruption", def.id);
          if (!binding || binding.definition.version !== def.version)
            fail(
              "ResumeIncompatible",
              "Interruption definition is not registered",
            );
          return {
            decision: "suspend",
            definitionId: def.id,
            definitionVersion: def.version,
            pluginId: binding.pluginId,
            payload: immutable(
              parsePayload(def.payloadSchema, data, { interruption: def.id }),
            ) as JsonValue,
          };
        }
        : undefined,
    onDecision:
      execution.runtime.hooks.kind(definition) === "decision"
        ? async (entry: {
          handlerId: string;
          index: number;
          decision: unknown;
        }) => {
          const value = entry.decision as ControlDecision | undefined;
          decisions.push(value ? (immutable(value) as JsonValue) : null);
          frame.cp.execution!.handlerCursor = {
            eventId: definition,
            handlerId: entry.handlerId,
            nextIndex: entry.index + 1,
            payload: immutable(
              definition === streamHooks.before &&
                frame.signals?.transientInput
                ? { input: [] }
                : (cursor?.payload ?? payload),
            ) as JsonValue,
            decisions,
          };
          if (value?.decision !== "suspend")
            await execution.commit(frame, "ExecutionTransition");
        }
        : undefined,
  });
  if (kind === "notification" && !cursor && !frame.registry.handles(definition)) {
    // As long as a dispatch without handlers takes: what a slow consumer still finds queued depends on it.
    await undefined;
    await undefined;
    frame.sink.emit(definition, payload, identity, handlerContext);
    return undefined as ResultOf<D>;
  }
  const context = handlerContext();
  // tool.progress is dispatched without being awaited, so nothing on the outcome's path waits for it.
  const dispatch = () => execution.runtime.hooks.dispatch(definition, payload, context, frame.registry);
  const value = await (definition === toolHooks.progress ? dispatch() : awaitedHook(execution, frame, definition, dispatch));
  if (execution.runtime.hooks.kind(definition) === "decision") {
    if ((value as ControlDecision | undefined)?.decision === "suspend")
      await suspend(
        execution,
        frame,
        value as ControlDecision,
        toolExecutionId,
      );
    // The loop drops these two once their step is over: a commit before that must still hold the decision.
    if (frame.cp.execution?.handlerCursor?.eventId === definition && definition !== modelHooks.select && definition !== turnHooks.decision)
      frame.cp.execution.handlerCursor = null;
  }
  if (execution.runtime.hooks.kind(definition) === "notification")
    frame.sink.emit(definition, payload, context);
  return value;
}

async function suspend(
  execution: ExecutionContext,
  frame: ExecutionFrame,
  decision: ControlDecision,
  toolExecutionId?: string,
): Promise<never> {
  if (decision.decision !== "suspend")
    fail("InvalidTransition", "Expected suspension decision");
  checkCancelled(frame.sink.controller.signal);
  const binding = frame.registry.find<{
    definition: InterruptionDefinition;
    pluginId: string;
  }>("interruption", decision.definitionId)!;
  const position = frame.cp.execution!,
    id = execution.ids.next("interrupt");
  const tool = toolExecutionId
    ? execution
      .rows<ToolExecutionRecord>(frame, "tool_executions")
      .find((t) => t.id === toolExecutionId)
    : null;
  const interrupt = {
    id,
    threadId: frame.cp.threadId,
    streamId: frame.stream.id,
    checkpointId: frame.cp.id,
    definitionId: decision.definitionId,
    definitionVersion: decision.definitionVersion,
    pluginId: decision.pluginId,
    payload: decision.payload,
    kind: "decision" as const,
    responseJsonSchema: binding.definition.responseJsonSchema,
    actionRef: tool
      ? {
        toolExecutionId: tool.id,
        toolName: tool.toolName,
        argumentsDigest: canonicalJson(tool.arguments),
      }
      : null,
    status: "pending" as const,
    response: null,
    resolvedDecision: null,
    createdAt: execution.clock.now(),
    resolvedAt: null,
    revision: frame.cp.revision,
  };
  execution.put(frame, "interrupts", interrupt);
  position.pendingInterruptId = id;
  position.phase = ExecutionPhase.Suspended;
  frame.stream.status = "suspended";
  await execution.commit(frame, "Suspended");
  await execution.updateUsage(frame);
  await execution.hook(frame, streamHooks.suspended, {
    ...streamOutcome(frame, interrupt),
    checkpointId: frame.cp.id,
  });
  throw new Suspension();
}
