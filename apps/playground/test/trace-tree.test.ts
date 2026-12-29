import { expect, it } from "vitest";
import type { GraphRunData, GraphStepData } from "@beavory/client";
import { storedProgress } from "../src/lib/graph-progress";
import { textsOf } from "../src/lib/run-texts";
import { findItem, graphTrace } from "../src/lib/trace-tree";

const step = (index: number, updates: Record<string, object>, state: object) => ({ index, nodes: Object.keys(updates), updates, state }) as unknown as GraphStepData;

it("lists every time a node ran, with the state it was given, and who asks last", () => {
  const run = {
    status: "suspended", input: { n: 0 }, reason: null, error: null, state: { n: 2 }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:09.000Z",
    interrupts: [{ id: "i", node: "check" }],
  } as unknown as GraphRunData;
  const steps = [step(0, { add: { n: 1 } }, { n: 1 }), step(1, { check: {} }, { n: 1 }), step(2, { add: { n: 2 } }, { n: 2 })];
  const trace = graphTrace("g", storedProgress(run, steps), run);
  expect(trace.children.map(({ name, status, source }) => [name, status, source.kind === "node" && source.before, source.kind === "node" && source.update])).toEqual([
    ["add", "done", { n: 0 }, { n: 1 }], ["check", "done", { n: 1 }, {}], ["add", "done", { n: 1 }, { n: 2 }], ["check", "waiting", { n: 2 }, null],
  ]);
  expect(trace).toMatchObject({ status: "suspended", durationMs: null });
  expect(findItem(trace, ({ source }) => source.kind === "node" && source.asked?.id === "i")).toBe(trace.children[3]);
});

it("takes the question and the last answer of a run, not of its chat", () => {
  const message = (id: string, role: string, text: string) => ({ id, role, content: [{ type: "text", text }] }) as unknown as Parameters<typeof textsOf>[1][number];
  const messages = [message("1", "user", "old"), message("2", "assistant", "old answer"), message("3", "user", "new"), message("4", "assistant", "let me look"), message("5", "assistant", "done")];
  expect(textsOf({ triggerMessageId: "3", outputMessageIds: ["4", "5"], output: null }, messages)).toEqual({ input: "new", output: "done" });
  expect(textsOf({ triggerMessageId: "1", outputMessageIds: ["2"], output: { ok: true } }, messages)).toEqual({ input: "old", output: '{"ok":true}' });
  expect(textsOf({ triggerMessageId: null, outputMessageIds: [], output: null }, messages)).toEqual({ input: "", output: "" });
});
