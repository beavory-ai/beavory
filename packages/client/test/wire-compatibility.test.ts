import { expectTypeOf, test } from "vitest";
import type * as Core from "@beavory/core";
import type * as Client from "../src/index.js";
import type * as Evals from "@beavory/evals";
import type * as Graph from "@beavory/graph";

// Core is a test oracle only; published client declarations must be standalone.
test("client-owned wire DTOs preserve the current server contract", () => {
  expectTypeOf<Client.State>().toEqualTypeOf<Client.Serialized<Core.RuntimeState>>();
  expectTypeOf<Client.GenerateResult>().toEqualTypeOf<Client.Serialized<Core.StreamOutcome>>();
  expectTypeOf<Client.SessionData>().toEqualTypeOf<Client.Serialized<Core.SessionRecord>>();
  expectTypeOf<Client.ThreadData>().toEqualTypeOf<Client.Serialized<Core.ThreadInfo>>();
  expectTypeOf<Client.CheckpointData>().toEqualTypeOf<Client.Serialized<Core.Checkpoint>>();
  expectTypeOf<Client.CheckpointSummary>().toEqualTypeOf<Client.Serialized<Core.CheckpointInfo>>();
  expectTypeOf<Client.HistoryPage>().toEqualTypeOf<Client.Serialized<Core.HistoryDataPage>>();
  expectTypeOf<Client.StreamData>().toEqualTypeOf<Client.Serialized<Core.StreamRecord>>();
  expectTypeOf<Client.TurnData>().toEqualTypeOf<Client.Serialized<Core.TurnRecord>>();
  expectTypeOf<Client.ModelAttemptData>().toEqualTypeOf<Client.Serialized<Core.ModelAttemptRecord>>();
  expectTypeOf<Client.ToolExecutionData>().toEqualTypeOf<Client.Serialized<Core.ToolExecutionRecord>>();
  expectTypeOf<Client.InterruptData>().toEqualTypeOf<Client.Serialized<Core.InterruptRecord>>();
  expectTypeOf<Client.RecordData>().toEqualTypeOf<Client.Serialized<Core.StoredRecord>>();
  expectTypeOf<Client.ExecutionReceipt>().toEqualTypeOf<Client.Serialized<Core.ExecutionReceipt>>();
  expectTypeOf<Awaited<ReturnType<Client.SessionClient["followUp"]>>>().toEqualTypeOf<Client.ExecutionReceipt>();
  expectTypeOf<Client.ModelInfo>().toEqualTypeOf<Client.Serialized<Core.SessionModelInfo> & { options?: Core.JsonObject }>();
  expectTypeOf<Client.GraphRunData>().toEqualTypeOf<Client.Serialized<Omit<Graph.GraphRun, "checkpoint">>>();
  expectTypeOf<Client.GraphRunData["leaseExpiresAt"]>().toEqualTypeOf<string | null>();
  expectTypeOf<Client.GraphStepData>().toEqualTypeOf<Client.Serialized<Graph.GraphStepRecord>>();
  expectTypeOf<Client.GraphAgentData>().toEqualTypeOf<Client.Serialized<Graph.GraphAgentRecord>>();
  expectTypeOf<Extract<Client.GraphStreamEvent, { type: "node.agent" }>["agent"]>().toEqualTypeOf<Client.Serialized<Graph.AgentRunUpdate>>();
  expectTypeOf<Client.GraphInterruptData>().toEqualTypeOf<Client.Serialized<Graph.GraphInterrupt>>();
  expectTypeOf<Omit<Client.GraphInfo, "links">>().toEqualTypeOf<Client.Serialized<Graph.GraphDescription>>();
  expectTypeOf<Client.GraphStreamEvent["type"]>().toEqualTypeOf<Graph.GraphEvent["type"]>();
  // Any graph's state may hold unset fields; on the wire they are dropped, so it is a JSON object.
  expectTypeOf<Omit<Client.GraphOutcomeData, "state">>().toEqualTypeOf<Client.Serialized<Omit<Graph.GraphOutcome, "checkpoint" | "state">>>();
  expectTypeOf<Client.GraphOutcomeData["state"]>().toEqualTypeOf<Core.JsonObject>();
  expectTypeOf<Extract<Client.GraphStreamEvent, { type: "graph.suspended" | "graph.end" }>["outcome"]>().toEqualTypeOf<Client.GraphOutcomeData>();
  // Graph call options over HTTP are the graph's, without the store the server passes.
  expectTypeOf<Exclude<keyof Client.GraphCallOptions, "signal">>().toEqualTypeOf<Exclude<keyof Graph.GraphCallOptions, "store" | "signal">>();
  expectTypeOf<Client.GraphAnswerInput>().toEqualTypeOf<Graph.GraphAnswer>();
});

test("evals DTOs and inputs are those of @beavory/evals", () => {
  expectTypeOf<Client.EvalDatasetData>().toEqualTypeOf<Client.Serialized<Evals.EvalDataset>>();
  expectTypeOf<Client.EvalCaseData>().toEqualTypeOf<Client.Serialized<Evals.EvalCase>>();
  expectTypeOf<Client.EvalExperimentData>().toEqualTypeOf<Client.Serialized<Evals.EvalExperiment>>();
  expectTypeOf<Client.EvalResultData>().toEqualTypeOf<Client.Serialized<Evals.EvalResult>>();
  expectTypeOf<Client.EvalComparisonData>().toEqualTypeOf<Client.Serialized<Evals.EvalComparison>>();
  expectTypeOf<Client.EvalRunScoreData>().toEqualTypeOf<Client.Serialized<Evals.EvalRunScore>>();
  expectTypeOf<Client.EvalScoreDayData>().toEqualTypeOf<Client.Serialized<Evals.EvalScoreDay>>();
  type Core = Evals.Evals;
  type Mine = Client.EvalsClient;
  expectTypeOf<keyof Mine["datasets"]>().toEqualTypeOf<keyof Core["datasets"]>();
  expectTypeOf<keyof Mine["cases"]>().toEqualTypeOf<keyof Core["cases"]>();
  // `run` would hold a request open for minutes: start, then read the experiment until it ended.
  expectTypeOf<keyof Mine["experiments"]>().toEqualTypeOf<Exclude<keyof Core["experiments"], "run">>();
  // `run` belongs to a schedule on the server.
  expectTypeOf<keyof Mine["monitor"]>().toEqualTypeOf<Exclude<keyof Core["monitor"], "run">>();
  expectTypeOf<keyof Mine["scorers"]>().toEqualTypeOf<keyof Core["scorers"]>();
  expectTypeOf<Awaited<ReturnType<Mine["scorers"]["list"]>>>().toEqualTypeOf<Client.Serialized<Evals.ScorerDescription>[]>();
  expectTypeOf<keyof Mine["feedback"]>().toEqualTypeOf<keyof Core["feedback"]>();
  type Input<F extends (...args: any[]) => unknown, N extends number = 0> = Client.Serialized<NonNullable<Parameters<F>[N]>>;
  expectTypeOf<Input<Mine["datasets"]["create"]>>().toEqualTypeOf<Client.Serialized<Evals.CreateEvalDataset>>();
  expectTypeOf<Input<Mine["datasets"]["update"], 1>>().toEqualTypeOf<Input<Core["datasets"]["update"], 1>>();
  expectTypeOf<Input<Mine["cases"]["create"]>>().toEqualTypeOf<Input<Core["cases"]["create"]>>();
  expectTypeOf<Input<Mine["cases"]["createFromRun"]>>().toEqualTypeOf<Input<Core["cases"]["createFromRun"]>>();
  expectTypeOf<Input<Mine["cases"]["update"], 1>>().toEqualTypeOf<Input<Core["cases"]["update"], 1>>();
  expectTypeOf<Input<Mine["experiments"]["answer"], 1>>().toEqualTypeOf<Input<Core["experiments"]["answer"], 1>>();
  type Keys<F extends (...args: any[]) => unknown, N extends number = 0> = Exclude<keyof NonNullable<Parameters<F>[N]>, "signal">;
  expectTypeOf<Keys<Mine["datasets"]["list"]>>().toEqualTypeOf<Keys<Core["datasets"]["list"]>>();
  expectTypeOf<Keys<Mine["cases"]["list"]>>().toEqualTypeOf<Keys<Core["cases"]["list"]>>();
  expectTypeOf<Keys<Mine["experiments"]["list"]>>().toEqualTypeOf<Keys<Core["experiments"]["list"]>>();
  expectTypeOf<Keys<Mine["experiments"]["results"], 1>>().toEqualTypeOf<Keys<Core["experiments"]["results"], 1>>();
  expectTypeOf<Keys<Mine["experiments"]["start"]>>().toEqualTypeOf<Keys<Core["experiments"]["start"]>>();
  expectTypeOf<Keys<Mine["experiments"]["continue"], 1>>().toEqualTypeOf<Keys<Core["experiments"]["continue"], 1>>();
  expectTypeOf<Keys<Mine["monitor"]["scores"]>>().toEqualTypeOf<Keys<Core["monitor"]["scores"]>>();
  expectTypeOf<Keys<Mine["monitor"]["summary"]>>().toEqualTypeOf<Keys<Core["monitor"]["summary"]>>();
  expectTypeOf<Input<Mine["monitor"]["delete"]>>().toEqualTypeOf<Input<Core["monitor"]["delete"]>>();
  expectTypeOf<Input<Mine["feedback"]["create"]>>().toEqualTypeOf<Input<Core["feedback"]["create"]>>();
  // What the client reads fits what it sends.
  expectTypeOf<Client.EvalCaseData["expected"]>().toExtend<NonNullable<Client.EvalCaseChanges["expected"]>>();
  expectTypeOf<Client.EvalCaseData["input"]>().toExtend<Client.CreateEvalCase["input"]>();
});

test("shared JSON types are exported from the client and match core", () => {
  expectTypeOf<Client.Scope>().toEqualTypeOf<Core.Scope>();
  expectTypeOf<Client.JsonValue>().toEqualTypeOf<Core.JsonValue>();
  expectTypeOf<Client.JsonObject>().toEqualTypeOf<Core.JsonObject>();
  expectTypeOf<Client.ErrorInfo>().toEqualTypeOf<Core.ErrorInfo>();
  expectTypeOf<Client.ModelRef>().toEqualTypeOf<Core.ModelRef>();
  type Schemas<T> = { [K in keyof T as K extends `${string}JsonSchema` ? K : never]: T[K] };
  expectTypeOf<Schemas<Client.ToolInfo>>().toEqualTypeOf<{ -readonly [K in keyof Schemas<Core.Tool>]: Schemas<Core.Tool>[K] }>();
  expectTypeOf<Client.AgentInfo["contextJsonSchema"]>().toEqualTypeOf<Core.Agent["contextJsonSchema"]>();
});
