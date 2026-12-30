import { expect, it } from "vitest";
import { z } from "zod";
import { Agent, Controller, createTool } from "../src/index.js";
import type { RecordedStep } from "../src/engine/run-recorder.js";
import { MockModel } from "../src/testing/index.js";

const recording = () => {
  const steps: RecordedStep[] = [], { signal } = new AbortController();
  Object.assign(signal, { [Symbol.for("beavory.agentRecorder")]: (step: RecordedStep) => steps.push(step) });
  return { steps, signal };
};
const agent = (id = "writer") => new Agent({
  id, instructions: "Write.", model: new MockModel([{ toolCalls: [{ name: "search", input: { q: "a" } }] }, { text: "done" }]),
  tools: { search: createTool({ name: "search", description: "Search", inputSchema: z.object({ q: z.string() }), execute: () => "found" }) },
});
const last = (steps: readonly RecordedStep[], kind: string) =>
  [...new Map(steps.flatMap(({ records }) => records).filter((entry) => entry.kind === kind).map(({ data }) => [data.id, data])).values()];

it("hands every step of a standalone execution to the recorder on its signal, each record and message once", async () => {
  const { steps, signal } = recording();
  const result = await agent().generate("hi", { signal });
  expect(result.status).toBe("completed");
  expect(steps[0]!.request).toMatchObject({ tools: ["search"], modelOptions: {}, output: null });
  expect(JSON.stringify(steps[0]!.request!.instructions)).toContain("Write.");
  expect(steps.slice(1).every((step) => step.request === undefined && step.stored === false && step.agentId === "writer")).toBe(true);
  expect(steps.flatMap(({ messages }) => messages).map(({ role }) => role)).toEqual(["user", "assistant", "tool", "assistant"]);
  expect(last(steps, "model_attempts")).toMatchObject([{ status: "succeeded" }, { status: "succeeded" }]);
  expect(last(steps, "tool_executions")).toMatchObject([{ toolName: "search", arguments: { q: "a" }, status: "succeeded" }]);
  expect(last(steps, "streams")).toMatchObject([{ status: "completed", agentId: "writer" }]);
  // A model call is seen while it runs.
  expect(steps.flatMap(({ records }) => records).some((entry) => entry.kind === "model_attempts" && entry.data.status === "running")).toBe(true);
});

it("hands over only the stream record of an execution that a Controller stores", async () => {
  const { steps, signal } = recording(), writer = agent("stored-writer"), controller = new Controller({ id: "writers", agent: writer });
  await controller.initialize();
  const { threadId } = await writer.generate("hi", { signal });
  expect(steps.length).toBeGreaterThan(0);
  expect(steps.every(({ stored, request, messages, records }) => stored && !request && !messages.length && records.every(({ kind }) => kind === "streams"))).toBe(true);
  expect(last(steps, "streams")).toMatchObject([{ status: "completed", threadId }]);
  await controller.dispose();
});
