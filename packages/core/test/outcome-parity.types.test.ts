import { expectTypeOf, test } from "vitest";
import type {
  Agent,
  AgentCallOptions,
  AgentInput,
  ExecutionReceipt,
  Session,
  SessionCallOptions,
  PayloadOf,
  RuntimeState,
  StreamOutcome,
} from "../src/index.js";

test("generate, stream.end and stream.suspended carry one outcome type", () => {
  expectTypeOf<Awaited<ReturnType<Agent["generate"]>>>().toEqualTypeOf<StreamOutcome>();
  expectTypeOf<PayloadOf<"stream.end">>().toEqualTypeOf<StreamOutcome>();
  expectTypeOf<PayloadOf<"stream.suspended">>().toEqualTypeOf<StreamOutcome & { checkpointId: string }>();
});

test("RuntimeState carries each outcome field once, flat", () => {
  expectTypeOf<RuntimeState>().not.toHaveProperty("outcome");
  expectTypeOf<RuntimeState["usage"]>().toEqualTypeOf<StreamOutcome["usage"]>();
  expectTypeOf<RuntimeState["reason"]>().toEqualTypeOf<StreamOutcome["reason"]>();
  expectTypeOf<RuntimeState["interrupt"]>().toEqualTypeOf<StreamOutcome["interrupt"]>();
  expectTypeOf<RuntimeState["error"]>().toEqualTypeOf<StreamOutcome["error"]>();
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
  expectTypeOf<SessionCallOptions>().toEqualTypeOf<Omit<AgentCallOptions, "id" | "scope" | "outputSchema">>();
  expectTypeOf<Awaited<ReturnType<Session["followUp"]>>>().toEqualTypeOf<ExecutionReceipt>();
  expectTypeOf<Awaited<ReturnType<Session["resume"]>>>().toEqualTypeOf<ExecutionReceipt>();
  expectTypeOf<Awaited<ReturnType<Session["recover"]>>>().toEqualTypeOf<ExecutionReceipt>();
  expectTypeOf<Session>().toHaveProperty("queue");
  expectTypeOf<Session>().toHaveProperty("sendSignal");
  expectTypeOf<Session["followUp"]>().not.toHaveProperty("count");
  expectTypeOf<Parameters<Session["abort"]>[0]>().toEqualTypeOf<{ reason?: string } | undefined>();
});
