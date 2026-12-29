import { expect, it } from "vitest";
import { terminalOf } from "../src/lib/terminal";
import type { ToolPart } from "../src/lib/transcript";

const tool = (given: Partial<ToolPart>): ToolPart => ({ type: "tool", id: "1", name: "exec_command", arguments: { command: "npm test" }, status: "succeeded", result: null, error: null, ...given });
const text = (value: unknown) => [{ type: "text" as const, text: JSON.stringify(value) }];

it("shows a command with what it printed, without colour codes", () => {
  expect(terminalOf(tool({ result: text({ stdout: "\u001b[32mok\u001b[0m\n", stderr: "warn\n", exitCode: 1, truncated: false }) })))
    .toEqual({ command: "npm test", output: "ok\nwarn\n", exitCode: 1 });
  expect(terminalOf(tool({ result: [{ type: "data", data: { stdout: "a", stderr: "", exitCode: null } }] }))).toEqual({ command: "npm test", output: "a", exitCode: null });
});
it("shows the command while it runs, and leaves other tools alone", () => {
  expect(terminalOf(tool({ status: "running" }))).toEqual({ command: "npm test", output: "", exitCode: null });
  expect(terminalOf(tool({ status: "running", arguments: { order: "1" } }))).toBeNull();
  expect(terminalOf(tool({ result: text({ jobId: "7" }) }))).toBeNull();
  expect(terminalOf(tool({ result: [{ type: "text", text: "{ not json" }] }))).toBeNull();
  // Waiting for an approval: the command has not started.
  expect(terminalOf(tool({ status: "suspended" }))).toBeNull();
});
