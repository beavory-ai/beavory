import { expect, it } from "vitest";
import type { GraphRunData, GraphStepData } from "@beavory/client";
import { storedProgress } from "../src/lib/graph-progress";
import { textsOf } from "../src/lib/run-texts";
import { callRows, chatRows, chatTotals } from "../src/lib/chat-rows";
import type { Row } from "../src/lib/run-list";
import { runTree } from "../src/lib/run-tree";
import { chatTrace, findItem, graphTrace, modelsOf, onlyModel, pathTo } from "../src/lib/trace-tree";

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
  expect(textsOf({ triggerMessageId: "1", outputMessageIds: ["2"], output: { ok: true } }, messages)).toEqual({ input: "old", output: "ok: true" });
  expect(textsOf({ triggerMessageId: null, outputMessageIds: [], output: null }, messages)).toEqual({ input: "", output: "" });
});

const metric = (knownTotal: number | null) => ({ knownTotal }), usage = (total: number | null) => ({ metrics: { totalTokens: metric(total), inputTokens: metric(total), outputTokens: metric(total) } });
const runOf = (id: string, second: number, question: string, tokens: number | null) => ({
  id, agentId: "a", threadId: "t", status: "completed", triggerMessageId: question, outputMessageIds: ["answer " + id], output: null, startedAt: `2026-01-01T00:00:0${second}.000Z`, durationMs: 1000, directUsage: usage(tokens),
}) as unknown as Parameters<typeof runTree>[0]["streams"][number];
const said = (id: string, role: string) => ({ id, role, content: [{ type: "reasoning", text: "hidden" }, { type: "text", text: "text of " + id }] }) as unknown as Parameters<typeof chatTotals>[1][number];

it("puts all runs of a chat in one trace, in the order they were asked", () => {
  const streams = [runOf("two", 2, "q2", null), runOf("one", 1, "q1", 30)], messages = [said("q1", "user"), said("answer one", "assistant"), said("q2", "user"), said("answer two", "assistant")];
  const trace = chatTrace(runTree({ streams, turns: [], attempts: [], tools: [], messages }), "Mice");
  expect(trace).toMatchObject({ durationMs: 2000, tokens: 30, status: "completed", startedAt: "2026-01-01T00:00:01.000Z" });
  expect(trace.children.map(({ id, name }) => [id, name])).toEqual([["one", "text of q1"], ["two", "text of q2"]]);
  // A run that no message started goes by its agent.
  expect(chatTrace(runTree({ streams: [runOf("one", 1, "gone", 1)], turns: [], attempts: [], tools: [] }), "Mice").children[0]!.name).toBe("a");
  expect(chatTotals(streams, messages)).toEqual({ runs: 2, durationMs: 2000, tokens: 30, texts: { input: "text of q1", output: "text of answer two" } });
});

it("lists a chat once, by its latest run", () => {
  const row = (key: string, threadId: string) => ({ key, owner: "a", status: "completed", startedAt: "", durationMs: 5, tokens: 5, run: { id: key, threadId } }) as unknown as Row;
  expect(chatRows([row("3", "t"), row("2", "other"), row("1", "t")]).map(({ key, run, tokens, runs }) => [key, (run as { id: string }).id, tokens, runs])).toEqual([["t", "3", null, null], ["other", "2", null, null]]);
});

it("shows the calls of one model, also those made inside a tool", () => {
  const streams = [runOf("two", 2, "q2", 1), runOf("one", 1, "q1", 1)];
  const call = (id: string, streamId: string, modelId: string, second: number, parentToolExecutionId: string | null = null) => ({ id, streamId, modelId, turnId: "turn " + streamId, parentToolExecutionId, startedAt: `2026-01-01T00:00:0${second}.000Z`, durationMs: 1, status: "succeeded", responseMessageId: "answer " + streamId, usage: { totalTokens: 9 } });
  const attempts = [call("c1", "one", "big", 1), call("c2", "one", "small", 3, "tool"), call("c3", "two", "big", 5)] as unknown as Parameters<typeof runTree>[0]["attempts"];
  const tools = [{ id: "tool", streamId: "one", turnId: "turn one", toolName: "work", parentToolExecutionId: null, startedAt: "2026-01-01T00:00:02.000Z", durationMs: 1, status: "succeeded" }] as unknown as Parameters<typeof runTree>[0]["tools"];
  const turns = ["one", "two"].map(id => ({ id: "turn " + id, streamId: id, index: 0 })) as unknown as Parameters<typeof runTree>[0]["turns"];
  const trace = chatTrace(runTree({ streams, turns, attempts, tools, messages: [said("q1", "user"), said("answer one", "assistant")] }), "Mice");
  expect(modelsOf(trace)).toEqual(["big", "small"]);
  expect(pathTo(trace, "c2").map(({ id }) => id)).toEqual(["chat", "one", "tool", "c2"]);
  expect(pathTo(trace, "nowhere")).toEqual([]);
  const shown = (model: string) => onlyModel(trace, model).children.map(({ id, children }) => [id, children.map(({ id }) => id)]);
  expect(shown("big")).toEqual([["one", ["c1"]], ["two", ["c3"]]]);
  expect(shown("small")).toEqual([["one", ["c2"]]]);
  const rows = [{ run: streams[1] }] as unknown as Row[];
  expect(callRows(rows, new Map([["t", { attempts, messages: [said("q1", "user"), said("answer one", "assistant")] }]])).map(({ row, texts }) => [row.key, row.owner, row.tokens, texts])).toEqual([
    ["c2", "small", 9, { input: "text of q1", output: "text of answer one" }], ["c1", "big", 9, { input: "text of q1", output: "text of answer one" }],
  ]);
  expect(callRows(rows, new Map())).toEqual([]);
});
