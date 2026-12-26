import { expectTypeOf, test } from "vitest";
import type {
  Agent,
  AgentCallOptions,
  AgentInput,
  AgentOutcome,
  AgentState,
  ContextInput,
  ContinuationCallOptions,
  ModelSelection,
  SessionContinuationOptions,
  ExecutionReceipt,
  Session,
  SessionCallOptions,
  PayloadOf,
  RuntimeState,
  StreamOutcome,
} from "../src/index.js";

test("generate, stream.end and stream.suspended carry one outcome type", () => {
  expectTypeOf<Awaited<ReturnType<Agent["generate"]>>>().toEqualTypeOf<AgentOutcome<Agent>>();
  expectTypeOf<AgentOutcome<Agent>>().toEqualTypeOf<StreamOutcome>();
  expectTypeOf<PayloadOf<"stream.end">>().toEqualTypeOf<StreamOutcome>();
  expectTypeOf<PayloadOf<"stream.suspended">>().toEqualTypeOf<StreamOutcome & { checkpointId: string }>();
});

test("RuntimeState carries each outcome field once, flat", () => {
  expectTypeOf<AgentState<Agent>>().toEqualTypeOf<RuntimeState>();
  expectTypeOf<RuntimeState>().not.toHaveProperty("outcome");
  expectTypeOf<RuntimeState["usage"]>().toEqualTypeOf<StreamOutcome["usage"]>();
  expectTypeOf<RuntimeState["reason"]>().toEqualTypeOf<StreamOutcome["reason"]>();
  expectTypeOf<RuntimeState["interrupt"]>().toEqualTypeOf<StreamOutcome["interrupt"]>();
  expectTypeOf<RuntimeState["error"]>().toEqualTypeOf<StreamOutcome["error"]>();
  expectTypeOf<RuntimeState["tools"]>().toEqualTypeOf<StreamOutcome["tools"]>();
  expectTypeOf<StreamOutcome["status"]>().toExtend<RuntimeState["status"]>();
});

test("the operation is the first argument of generate and stream", () => {
  expectTypeOf<Parameters<Agent["generate"]>[0]>().toEqualTypeOf<AgentInput>();
  expectTypeOf<Parameters<Agent["stream"]>[0]>().toEqualTypeOf<AgentInput>();
  expectTypeOf<Parameters<Agent["generate"]>[1]>().toEqualTypeOf<Parameters<Agent["stream"]>[1]>();
  expectTypeOf<Agent>().not.toHaveProperty("resume");
  const agent = {} as Agent;
  // @ts-expect-error id is only for new executions
  void (() => agent.stream({ resume: { interrupt: { id: "i", threadId: "t" }, value: true } }, { id: "s" }));
  void (() =>
    // @ts-expect-error resume and recover are separate inputs
    agent.stream({ resume: { interrupt: { id: "i", threadId: "t" }, value: true }, recover: { threadId: "t", streamId: "s" } }));
});

test("a Session takes the Agent's call options and returns execution receipts", () => {
  expectTypeOf<SessionCallOptions>().toEqualTypeOf<Omit<AgentCallOptions, "id" | "scope">>();
  expectTypeOf<SessionCallOptions<Agent>>().toEqualTypeOf<Omit<AgentCallOptions<ModelSelection, ContextInput<Agent>>, "id" | "scope">>();
  expectTypeOf<SessionContinuationOptions<Agent>>().toEqualTypeOf<Omit<ContinuationCallOptions<ModelSelection, ContextInput<Agent>>, "scope">>();
  expectTypeOf<Awaited<ReturnType<Session["followUp"]>>>().toEqualTypeOf<ExecutionReceipt>();
  expectTypeOf<Awaited<ReturnType<Session["resume"]>>>().toEqualTypeOf<ExecutionReceipt>();
  expectTypeOf<Awaited<ReturnType<Session["recover"]>>>().toEqualTypeOf<ExecutionReceipt>();
  expectTypeOf<Session["followUp"]>().toHaveProperty("count");
  expectTypeOf<Session>().toHaveProperty("sendSignal");
  expectTypeOf<Session["followUp"]>().toHaveProperty("isEmpty");
  expectTypeOf<Parameters<Session["abort"]>[0]>().toEqualTypeOf<{ reason?: string } | undefined>();
});
