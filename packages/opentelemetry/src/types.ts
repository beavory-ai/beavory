import { z } from "zod";
import type { Span } from "@opentelemetry/api";
import type { SpanExporter } from "@opentelemetry/sdk-trace-base";
import type { JsonObject, MessageData, ModelUsage } from "@beavory/core";

export interface TraceAdapter {
  createExporter(): SpanExporter;
}

export interface OpenTelemetryOptions {
  adapters: readonly TraceAdapter[];
  /** Export each completed span immediately instead of batching. Defaults to false. */
  realtime?: boolean;
  /** OTel service.name resource attribute. */
  serviceName?: string;
  /** Override the shared trace name; individual tool/model names are unchanged. */
  traceName?: string;
  /** Application-defined tags propagated to every observation. */
  tags?: readonly string[];
  /**
   * Export prompts, instructions, messages, tool arguments and tool results.
   * Defaults to true; false keeps only structure, identity, timing, usage and errors.
   */
  content?: boolean;
}

export type ObservationType = "agent" | "span" | "generation" | "tool";
export interface ObservationAttributes {
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
  model?: string;
  modelParameters?: Record<string, string | number>;
  usage?: ModelUsage;
  completionStartTime?: Date;
  level?: "ERROR" | "WARNING";
  statusMessage?: string;
}

interface TurnTrace {
  span: Span;
  output: MessageData[];
}
export const THREAD_TRACE_SCHEMA = z.object({ turnCount: z.number(), turnId: z.string() });
export type ThreadTraceState = z.output<typeof THREAD_TRACE_SCHEMA>;
export interface ExecutionTrace {
  root: Span;
  link?: ThreadTraceState;
  turns: Map<string, TurnTrace>;
  output: MessageData[];
  models: Map<string, Span>;
  tools: Map<string, Span>;
  calls: Map<string, { name: string; arguments: JsonObject }>;
  firstOutputs: Set<string>;
  currentTurn?: string;
  turnStartedAt?: string;
  identity: Record<string, unknown>;
}
