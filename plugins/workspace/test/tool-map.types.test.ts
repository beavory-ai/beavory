import { Agent, type AgentEvent, type AgentState, type ModelRef, type ToolExecutionOf, type ToolMap } from "@beavory/core";
import { expectTypeOf, test } from "vitest";
// Importing the package declares its tools.
import "../src/index.js";

// Nothing here runs: the Agent is built inside a function that is never called.
const model: ModelRef = { providerId: "p", modelId: "m" };
const typedAgent = () => new Agent({ id: "a", model });
type TypedAgent = ReturnType<typeof typedAgent>;
type Named<T, N> = Extract<T, { toolName: N }>;
type StateTool<N> = Named<AgentState<TypedAgent>["tools"][number], N>;
type InputOf<N extends keyof ToolMap> = Parameters<ToolMap[N]["execute"]>[0];
type CommandResult = { stdout: string; stderr: string; exitCode: number | null; truncated: boolean };

test("the workspace tools are in ToolMap under their default names with their input types", () => {
  expectTypeOf<InputOf<"read_file">>().toEqualTypeOf<{ path: string; startLine?: number | undefined; limit?: number | undefined }>();
  expectTypeOf<InputOf<"edit_file">>().toEqualTypeOf<{ path: string; edits: { oldText: string; newText: string }[] }>();
  expectTypeOf<InputOf<"apply_patch">>().toEqualTypeOf<{ patch: string }>();
  expectTypeOf<InputOf<"exec_command">>().toEqualTypeOf<{ command: string; reason: string; timeoutSeconds?: number | undefined; background?: boolean | undefined }>();
  expectTypeOf<InputOf<"stop_command">>().toEqualTypeOf<{ jobId: string }>();
  expectTypeOf<InputOf<"command_output">>().toEqualTypeOf<{ jobId: string }>();
});

test("a typed Agent's state, records and events carry the workspace tools' outputs and exec_command's progress", () => {
  expectTypeOf<StateTool<"read_file">["output"]>().toEqualTypeOf<{ text: string; nextLine: number | null } | null>();
  expectTypeOf<StateTool<"edit_file">["output"]>().toEqualTypeOf<string | null>();
  expectTypeOf<StateTool<"apply_patch">["output"]>().toEqualTypeOf<{ paths: string[] } | null>();
  expectTypeOf<StateTool<"exec_command">["output"]>().toEqualTypeOf<CommandResult | { jobId: string } | null>();
  expectTypeOf<StateTool<"stop_command">["output"]>().toEqualTypeOf<{ stopped: string } | null>();
  expectTypeOf<StateTool<"command_output">["output"]>()
    .toEqualTypeOf<{ output: string; truncated: boolean; running: boolean; exitCode: number | null } | null>();
  expectTypeOf<StateTool<"exec_command">["progress"]>().toEqualTypeOf<{ stream: "stdout" | "stderr"; text: string } | null>();
  // A tool without a progressSchema has no progress.
  expectTypeOf<StateTool<"read_file">["progress"]>().toEqualTypeOf<null>();
  expectTypeOf<Named<ToolExecutionOf<TypedAgent>, "apply_patch">["output"]>().toEqualTypeOf<{ paths: string[] } | null>();
  type Progress = Named<AgentEvent<TypedAgent, "tool.progress">["payload"], "exec_command">["progress"];
  expectTypeOf<Progress>().toEqualTypeOf<{ stream: "stdout" | "stderr"; text: string }>();
});
