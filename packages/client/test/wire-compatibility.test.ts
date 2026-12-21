import { expectTypeOf, test } from "vitest";
import type * as Core from "@tessar/core";
import type * as Client from "../src/index.js";
import type * as Graph from "@tessar/graph";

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
  expectTypeOf<Client.GraphStepData>().toEqualTypeOf<Client.Serialized<Graph.GraphStepRecord>>();
  expectTypeOf<Client.GraphInterruptData>().toEqualTypeOf<Client.Serialized<Graph.GraphInterrupt>>();
  expectTypeOf<Omit<Client.GraphInfo, "links">>().toEqualTypeOf<Client.Serialized<Graph.GraphDescription>>();
  expectTypeOf<Client.GraphStreamEvent["type"]>().toEqualTypeOf<Graph.GraphEvent["type"]>();
  // Any graph's state may hold unset fields; on the wire they are dropped, so it is a JSON object.
  expectTypeOf<Omit<Client.GraphOutcomeData, "state">>().toEqualTypeOf<Client.Serialized<Omit<Graph.GraphOutcome, "checkpoint" | "state">>>();
  expectTypeOf<Client.GraphOutcomeData["state"]>().toEqualTypeOf<Core.JsonObject>();
  expectTypeOf<Extract<Client.GraphStreamEvent, { type: "graph.suspended" | "graph.end" }>["outcome"]>().toEqualTypeOf<Client.GraphOutcomeData>();
});
