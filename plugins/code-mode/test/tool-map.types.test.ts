import { Agent, type AgentEvent, type AgentState, type InterruptOf, type JsonValue, type ModelRef, type ToolMap } from "@beavory/core";
import { expectTypeOf, test } from "vitest";
// Importing the package declares its tool.
import type { CodeModePending } from "../src/index.js";

// Nothing here runs: the Agent is built inside a function that is never called.
const model: ModelRef = { providerId: "p", modelId: "m" };
const typedAgent = () => new Agent({ id: "a", model });
type TypedAgent = ReturnType<typeof typedAgent>;
type Named<T, N> = Extract<T, { toolName: N }>;
type RunOutput =
  | { result: JsonValue; logs: string[] }
  | { error: { name: string; message: string; line?: number | undefined }; logs: string[] };
type RunProgress =
  | { tool: string; seq: number; status: "started" | "completed" | "failed" }
  | { tool: string; seq: number; progress: JsonValue }
  | { logs: string[] };

test("codemode is in ToolMap with its input, output and progress types", () => {
  expectTypeOf<Parameters<ToolMap["codemode"]["execute"]>[0]>().toEqualTypeOf<{ code: string }>();
  type State = Named<AgentState<TypedAgent>["tools"][number], "codemode">;
  expectTypeOf<State["output"]>().toEqualTypeOf<RunOutput | null>();
  expectTypeOf<State["progress"]>().toEqualTypeOf<RunProgress | null>();
  expectTypeOf<Named<AgentEvent<TypedAgent, "tool.progress">["payload"], "codemode">["progress"]>().toEqualTypeOf<RunProgress>();
});

test("a paused codemode run is a tool-result interrupt whose payload is CodeModePending", () => {
  type Interrupt = Extract<InterruptOf<TypedAgent>, { definitionId: "codemode" }>;
  expectTypeOf<Interrupt["kind"]>().toEqualTypeOf<"tool-result">();
  expectTypeOf<Interrupt["payload"]>().toEqualTypeOf<CodeModePending | null>();
});
