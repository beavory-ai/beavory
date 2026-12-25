import { expect, it } from "vitest";
import type { JsonObject } from "@beavory/core";
import type { GraphInterrupt, StepEntry } from "../src/events.js";
import { finishGraphRun, prepareGraphRun, stepGraphRun } from "../src/run-state.js";

const UNSTORABLE = ["value: expected text without U+0000 or lone surrogates"];
const NOT_JSON = ["value: expected JSON data"];
const INTERRUPT: GraphInterrupt = { id: "0:a", node: "a", definitionId: "approve", definitionVersion: 1, payload: null, responseJsonSchema: {} };
const step = (patch: Partial<StepEntry<JsonObject>>): StepEntry<JsonObject> => ({ index: 0, nodes: ["a"], updates: { a: {} }, state: {}, ...patch });
const invalidData = (target: string, issues: string[], details: Record<string, unknown> = {}) =>
  expect.objectContaining({ code: "InvalidData", details: { target, issues, ...details } });

it.each([
  ["input with U+0000", { input: { text: "a\u0000b" } }, "input", UNSTORABLE],
  ["input that is not JSON", { input: { n: Number.NaN } }, "input", NOT_JSON],
  ["context with a lone surrogate", { input: null, context: { t: "\ud800" } }, "context", UNSTORABLE],
])("create rejects %s with its target and a fixed issue", (_, patch, target, issues) => {
  expect(() => prepareGraphRun({ graphId: "g", ...patch } as never)).toThrowError(invalidData(target, issues));
});

it("step names the field and node it rejects", () => {
  const run = prepareGraphRun({ graphId: "g", input: null });
  expect(() => stepGraphRun(run, run.version, step({ state: { v: "a\u0000b" } }))).toThrowError(invalidData("state", UNSTORABLE));
  expect(() => stepGraphRun(run, run.version, step({ updates: { a: {}, b: { at: new Date() } as never } })))
    .toThrowError(invalidData("update", NOT_JSON, { node: "b" }));
});

it("finish names the payload, state or context it rejects", () => {
  const run = prepareGraphRun({ graphId: "g", input: null });
  const checkpoint = {} as never;
  expect(() => finishGraphRun(run, run.version, {
    status: "suspended", state: {}, interrupts: [INTERRUPT, { ...INTERRUPT, id: "0:b", payload: { text: "\ud800" } }], checkpoint,
  })).toThrowError(invalidData("payload", UNSTORABLE, { interruptId: "0:b" }));
  expect(() => finishGraphRun(run, run.version, { status: "completed", state: { v: "a\u0000b" } }))
    .toThrowError(invalidData("state", UNSTORABLE));
  expect(() => finishGraphRun(run, run.version, { status: "completed", state: {}, context: { t: "a\u0000b" } }))
    .toThrowError(invalidData("context", UNSTORABLE));
});

it("step names the node when its update also made the merged state unstorable", () => {
  const run = prepareGraphRun({ graphId: "g", input: null });
  expect(() => stepGraphRun(run, run.version, step({ updates: { a: {}, b: { v: "a\u0000b" } }, state: { v: "a\u0000b" } })))
    .toThrowError(invalidData("update", UNSTORABLE, { node: "b" }));
});
