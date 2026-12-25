import type { Span } from "@opentelemetry/api";
import {
  model,
  text,
  reasoning,
  type ModelUsage,
  type PluginContext,
} from "@beavory/core";
import { TRACE_ATTRIBUTE } from "./attributes.js";
import { time, type TraceRuntime } from "./trace.js";

/** Records model requests, retries, usage and time to first output. */
export function registerModelHooks(
  beavory: PluginContext,
  tracing: TraceRuntime,
): void {
  const { content, current, update, parentTurn, start, end, failure } = tracing;
  const capturedInstructions = new WeakSet<Span>();
  beavory.hook(model.start, (event) => {
    const state = current(event);
    if (!state || state.models.has(event.payload.attemptId)) return;
    const { attemptId, request, purpose, parentToolExecutionId, turnId } =
      event.payload;
    if (turnId && purpose !== "auxiliary") state.currentTurn = turnId;
    if (purpose !== "auxiliary" && request) {
      // Keep the first effective primary instructions for root display without
      // replacing the invocation input or letting later Turns overwrite it.
      if (content && !capturedInstructions.has(state.root)) {
        state.root.setAttribute(
          TRACE_ATTRIBUTE.INSTRUCTIONS,
          JSON.stringify(request.instructions),
        );
        capturedInstructions.add(state.root);
      }
      update(parentTurn(state, event, turnId), "span", {
        input: request,
        metadata: { inputSource: "normalized-context" },
      });
    }
    const parent = parentToolExecutionId
      ? state.tools.get(parentToolExecutionId)
      : undefined;
    const span = start(
      event.payload.model.modelId,
      "generation",
      event,
      {
        ...state.identity,
        attemptId,
        purpose,
        parentToolExecutionId,
        turnId,
        providerId: event.payload.model.providerId,
        ...(content && { options: request?.options }),
      },
      parent ??
      (purpose === "auxiliary" && state.currentTurn !== turnId
        ? state.root
        : parentTurn(state, event, turnId)),
      {
        model: event.payload.model.modelId,
        input: request,
        ...(content && {
          modelParameters: Object.fromEntries(
            Object.entries(request?.options ?? {}).filter(
              ([, value]) =>
                typeof value === "string" || typeof value === "number",
            ),
          ) as Record<string, string | number>,
        }),
      },
      event.payload.startedAt,
    );
    state.models.set(attemptId, span);
  });
  for (const name of [text.delta, reasoning.delta] as const)
    beavory.hook(name, (event) => {
      if (!event.payload.delta) return;
      const state = current(event),
        span = state?.models.get(event.payload.attemptId);
      if (!span || state!.firstOutputs.has(event.payload.attemptId)) return;
      state!.firstOutputs.add(event.payload.attemptId);
      update(span, "generation", {
        completionStartTime: time(event) ?? new Date(),
      });
    });
  const recordUsage = (span: Span, usage: ModelUsage) =>
    update(span, "generation", {
      usage,
      metadata: { usage },
    });
  beavory.hook(model.usage, (event) => {
    const span = current(event)?.models.get(event.payload.attemptId);
    if (span) recordUsage(span, event.payload.usage);
  });
  beavory.hook(model.end, (event) => {
    const state = current(event),
      span = state?.models.get(event.payload.attemptId);
    if (!span) return;
    const { response } = event.payload;
    if (response.usage) recordUsage(span, response.usage);
    update(span, "generation", {
      output: response.message,
      metadata: {
        finishReason: response.finishReason,
        providerRequestId: response.providerRequestId,
      },
    });
    if (event.payload.purpose !== "auxiliary")
      for (const part of response.message.content)
        if (part.type === "tool-call")
          state!.calls.set(part.toolCallId, {
            name: part.toolName,
            arguments: part.arguments,
          });
    end(span, event, event.payload.endedAt);
    state!.models.delete(event.payload.attemptId);
    state!.firstOutputs.delete(event.payload.attemptId);
  });
  beavory.hook(model.error, (event) => {
    const state = current(event),
      span = state?.models.get(event.payload.attemptId);
    if (!span) return;
    failure(span, "generation", event.payload.error);
    end(span, event, event.payload.endedAt);
    state!.models.delete(event.payload.attemptId);
    state!.firstOutputs.delete(event.payload.attemptId);
  });
}
