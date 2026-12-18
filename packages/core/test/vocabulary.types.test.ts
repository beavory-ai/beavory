import { expectTypeOf, test } from "vitest";
import type {
  CheckpointCause,
  CheckpointInfo,
  DiscardCause,
  InterruptRecord,
  InterruptStatus,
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
