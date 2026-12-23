import { expectTypeOf, test } from "vitest";
import type { StructuredOutputMode } from "../src/state/schema.js";
import type {
  CheckpointCause,
  CheckpointInfo,
  DiscardCause,
  InterruptRecord,
  InterruptStatus,
  PluginStateSnapshot,
  Scope,
  StreamRecord,
  ModelAttemptRecord,
  ModelAttemptStatus,
  ResumeReason,
  StateTool,
  StreamOutcomeStatus,
  StreamStatus,
  Thread,
  ToolExecutionRecord,
  ToolExecutionStatus,
  TurnRecord,
  TurnStatus,
  PayloadOf,
  ToolExecutionContext,
  ErrorInfo,
  ExecutionPosition,
  ModelRef,
  MessageData,
  ContentPart,
  RuntimePart,
  JsonObject,
  JsonValue,
  DISCARD_CAUSE,
  INTERRUPT_STATUS,
  MODEL_ATTEMPT_STATUS,
  RESUME_REASON,
  STREAM_OUTCOME_STATUS,
  STREAM_STATUS,
  TOOL_EXECUTION_STATUS,
  TURN_STATUS,
} from "../src/index.js";

type ValuesOf<T> = T[keyof T];

test("each status union equals its constant object", () => {
  expectTypeOf<ValuesOf<typeof STREAM_STATUS>>().toEqualTypeOf<StreamStatus>();
  expectTypeOf<ValuesOf<typeof STREAM_OUTCOME_STATUS>>().toEqualTypeOf<StreamOutcomeStatus>();
  expectTypeOf<ValuesOf<typeof TOOL_EXECUTION_STATUS>>().toEqualTypeOf<ToolExecutionStatus>();
  expectTypeOf<ValuesOf<typeof TURN_STATUS>>().toEqualTypeOf<TurnStatus>();
  expectTypeOf<ValuesOf<typeof MODEL_ATTEMPT_STATUS>>().toEqualTypeOf<ModelAttemptStatus>();
  expectTypeOf<ValuesOf<typeof INTERRUPT_STATUS>>().toEqualTypeOf<InterruptStatus>();
  expectTypeOf<ValuesOf<typeof RESUME_REASON>>().toEqualTypeOf<ResumeReason>();
  expectTypeOf<ValuesOf<typeof DISCARD_CAUSE>>().toEqualTypeOf<DiscardCause>();
});

test("records, events and state use the named unions", () => {
  expectTypeOf<TurnRecord["status"]>().toEqualTypeOf<TurnStatus>();
  expectTypeOf<ModelAttemptRecord["status"]>().toEqualTypeOf<ModelAttemptStatus>();
  expectTypeOf<ToolExecutionRecord["status"]>().toEqualTypeOf<ToolExecutionStatus>();
  expectTypeOf<InterruptRecord["status"]>().toEqualTypeOf<InterruptStatus>();
  expectTypeOf<StateTool["status"]>().toEqualTypeOf<ToolExecutionStatus>();
  expectTypeOf<PayloadOf<"tool.end">["status"]>().toEqualTypeOf<ToolExecutionStatus>();
  expectTypeOf<PayloadOf<"stream.end">["status"]>().toEqualTypeOf<StreamOutcomeStatus>();
  expectTypeOf<PayloadOf<"stream.error">["persistedStatus"]>().toEqualTypeOf<StreamStatus | null>();
  expectTypeOf<PayloadOf<"stream.resumed">["reason"]>().toEqualTypeOf<ResumeReason>();
  expectTypeOf<PayloadOf<"session.input.discarded">["cause"]>().toEqualTypeOf<DiscardCause>();
  expectTypeOf<PayloadOf<"thread.deleted">["permanent"]>().toEqualTypeOf<boolean>();
  expectTypeOf<CheckpointInfo["cause"]>().toEqualTypeOf<CheckpointCause>();
  expectTypeOf<NonNullable<Parameters<Thread["listStreams"]>[0]>["status"]>().toEqualTypeOf<StreamStatus | undefined>();
});

test("tool events and runtime tools carry the tool name", () => {
  expectTypeOf<PayloadOf<"tool.start">>().toEqualTypeOf<{
    toolExecutionId: string; toolCallId: string; toolName: string; turnId: string;
    arguments: JsonObject; startedAt: string;
  }>();
  expectTypeOf<PayloadOf<"tool.progress">>().toEqualTypeOf<{
    toolExecutionId: string; toolCallId: string; toolName: string; progress: JsonValue;
  }>();
  expectTypeOf<PayloadOf<"tool.end">>().toEqualTypeOf<{
    toolExecutionId: string; toolCallId: string; toolName: string; status: ToolExecutionStatus;
    result: MessageData; output: JsonValue | null; error: ErrorInfo | null; startedAt: string | null; endedAt: string | null;
  }>();
  expectTypeOf<StateTool>().toHaveProperty("toolName");
  expectTypeOf<ToolExecutionContext>().not.toHaveProperty("emit");
});

test("stream, turn and model events carry required timestamps and the model", () => {
  expectTypeOf<PayloadOf<"stream.started">>().toEqualTypeOf<{ model: ModelRef; checkpointId: string; startedAt: string; structuredOutput: StructuredOutputMode | null }>();
  expectTypeOf<ExecutionPosition>().toHaveProperty("model");
  expectTypeOf<ExecutionPosition>().not.toHaveProperty("modelRef");
  expectTypeOf<PayloadOf<"stream.error">["startedAt"]>().toEqualTypeOf<string | null>();
  expectTypeOf<PayloadOf<"stream.error">["endedAt"]>().toEqualTypeOf<string | null>();
  expectTypeOf<PayloadOf<"turn.start">["startedAt"]>().toEqualTypeOf<string>();
  expectTypeOf<PayloadOf<"turn.end">["endedAt"]>().toEqualTypeOf<string>();
  expectTypeOf<PayloadOf<"model.start">["purpose"]>().toEqualTypeOf<"primary" | "auxiliary">();
  expectTypeOf<PayloadOf<"model.end">["endedAt"]>().toEqualTypeOf<string>();
  expectTypeOf<PayloadOf<"turn.end">["startedAt"]>().toEqualTypeOf<string>();
  expectTypeOf<PayloadOf<"model.end">["startedAt"]>().toEqualTypeOf<string>();
  expectTypeOf<PayloadOf<"model.error">["endedAt"]>().toEqualTypeOf<string>();
  expectTypeOf<PayloadOf<"model.usage">["purpose"]>().toEqualTypeOf<"primary" | "auxiliary">();
});

test("records and plugin state use the unified field names", () => {
  expectTypeOf<StreamRecord>().toHaveProperty("reason");
  expectTypeOf<StreamRecord>().not.toHaveProperty("stopReason");
  expectTypeOf<TurnRecord>().toHaveProperty("reason");
  expectTypeOf<TurnRecord>().not.toHaveProperty("stopReason");
  expectTypeOf<StreamRecord["scope"]>().toEqualTypeOf<Scope>();
  expectTypeOf<TurnRecord["scope"]>().toEqualTypeOf<Scope>();
  expectTypeOf<ModelAttemptRecord["scope"]>().toEqualTypeOf<Scope>();
  expectTypeOf<ToolExecutionRecord["scope"]>().toEqualTypeOf<Scope>();
  expectTypeOf<ToolExecutionRecord>().toHaveProperty("response");
  expectTypeOf<ToolExecutionRecord>().not.toHaveProperty("resume");
  expectTypeOf<InterruptRecord["kind"]>().toEqualTypeOf<"decision" | "tool-result">();
  expectTypeOf<InterruptRecord>().toHaveProperty("responseJsonSchema");
  expectTypeOf<InterruptRecord>().not.toHaveProperty("responseSchema");
  expectTypeOf<PluginStateSnapshot>().toHaveProperty("version");
  expectTypeOf<PluginStateSnapshot>().not.toHaveProperty("schemaVersion");
});

test("committed and streaming tool-call parts share the toolName field", () => {
  type CommittedCall = Extract<ContentPart, { type: "tool-call" }>;
  type StreamingCall = Extract<RuntimePart, { type: "tool-call" }>;
  expectTypeOf<CommittedCall["toolName"]>().toEqualTypeOf<StreamingCall["toolName"]>();
  expectTypeOf<CommittedCall>().not.toHaveProperty("name");
});
