import { expectTypeOf, test } from "vitest";
import type * as Core from "@beavory/core";
import type * as Client from "../src/index.js";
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
