import { expect, it } from "vitest";
import type { ModelAttemptData, StreamData, ToolExecutionData, TurnData } from "@beavory/client";
import { runTree, type Step } from "../src/lib/run-tree";

const at = (second: number) => new Date(second * 1000).toISOString();
const stream = (id: string, second: number) => ({ id, startedAt: at(second) }) as StreamData;
const turn = (id: string, streamId: string, index: number) => ({ id, streamId, index }) as TurnData;
const attempt = (id: string, turnId: string, second: number | null, parentToolExecutionId: string | null = null) =>
  ({ id, turnId, parentToolExecutionId, startedAt: second === null ? null : at(second), endedAt: at(99) }) as unknown as ModelAttemptData;
const tool = (id: string, turnId: string, second: number | null, parentToolExecutionId: string | null = null) =>
  ({ id, turnId, parentToolExecutionId, startedAt: second === null ? null : at(second) }) as unknown as ToolExecutionData;
type Shape = string | { [id: string]: Shape[] };
const shape = (steps: readonly Step[]): Shape[] => steps.map(({ record, children }) => children.length ? { [record.id]: shape(children) } : record.id);

it("orders the turns and steps of each run, the latest run first", () => {
  const runs = runTree({
    streams: [stream("s1", 1), stream("s2", 50)],
    turns: [turn("t2", "s1", 1), turn("t1", "s1", 0), turn("t3", "s2", 0)],
    attempts: [attempt("a2", "t2", 6), attempt("a1", "t1", 2), attempt("a3", "t3", 51)],
    tools: [tool("x1", "t1", 4)],
  });
  expect(runs.map(run => [run.stream.id, run.turns.map(({ turn, steps }) => [turn.id, shape(steps)])])).toEqual([
    ["s2", [["t3", ["a3"]]]],
    ["s1", [["t1", ["a1", "x1"]], ["t2", ["a2"]]]],
  ]);
});

it("shows a retried model call twice, nests what a tool ran, and puts a step that has not started last", () => {
  const [run] = runTree({
    streams: [stream("s", 1)], turns: [turn("t", "s", 0)],
    attempts: [attempt("retry", "t", 3), attempt("first", "t", 2), attempt("inside", "t", 6, "x")],
    tools: [tool("waiting", "t", null), tool("child", "t", 7, "x"), tool("x", "t", 5), tool("lost", "t", 8, "not-loaded")],
  });
  expect(shape(run!.turns[0]!.steps)).toEqual(["first", "retry", { x: ["inside", "child"] }, "lost", "waiting"]);
});
