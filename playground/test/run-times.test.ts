import { expect, it } from "vitest";
import { answerTokens, runTree, type Usage } from "../src/lib/run-tree";

it("takes the time of a message from its run or its call, and none where there is none", () => {
  const [run] = runTree({
    streams: [{ id: "s", triggerMessageId: "question", startedAt: "t1" }], turns: [],
    attempts: [{ responseMessageId: "answer", endedAt: "t2", startedAt: "t1", parentToolExecutionId: null }, { responseMessageId: "running", endedAt: null, startedAt: "t1", parentToolExecutionId: null }],
    tools: [{ id: "x", toolCallId: "call", endedAt: "t3", startedAt: "t2", parentToolExecutionId: null }],
    messages: [{ id: "question" }, { id: "answer" }, { id: "result", toolCallId: "call" }, { id: "lost", toolCallId: "other" }, { id: "running" }],
  } as unknown as Parameters<typeof runTree>[0]);
  expect(Object.fromEntries(run!.times)).toEqual({ question: "t1", answer: "t2", result: "t3" });
});

it("counts an answer without its thoughts only when the provider told both", () => {
  const of = (outputTokens: number | null, reasoningOutputTokens: number | null) => answerTokens({ outputTokens, reasoningOutputTokens } as Usage);
  expect([of(706, 532), of(7, 0), of(7, null), of(null, 4), of(3, 4)]).toEqual([174, 7, null, null, null]);
});
