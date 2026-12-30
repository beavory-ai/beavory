import { expect, it } from "vitest";
import { newsOf, seenKey, unseen } from "../src/lib/news";

const run = { key: "r", owner: "support", status: "failed", startedAt: "2026-12-30T10:00:00.000Z", durationMs: 60_000, tokens: null, run: { id: "r", threadId: "t", error: { code: "X", message: "No model" }, startedAt: "2026-12-30T10:00:00.000Z", endedAt: "2026-12-30T10:01:00.000Z" } } as never;
const experiment = (id: string, status: string, endedAt: string | null) => ({ id, datasetId: "orders", status, endedAt, summary: { passed: 1, total: 2 } }) as never;
const bad = { id: "f", agentId: "support", threadId: "t", createdAt: "2026-12-30T10:03:00.000Z", reason: "Wrong order" } as never;

it("tells what ended lately, the newest first, by when it happened", () => {
  const news = newsOf({ failed: [run], experiments: [experiment("done", "completed", "2026-12-30T10:02:00.000Z"), experiment("open", "waiting", null), experiment("stopped", "cancelled", "2026-12-30T10:02:00.000Z"), experiment("broke", "failed", "2026-12-30T09:00:00.000Z")], feedback: [bad] });
  expect(news.map(({ what, name, detail }) => [what, name, detail])).toEqual([["Answer disliked", "support", "Wrong order"], ["Experiment ended", "orders", "1 of 2 passed"], ["Run failed", "support", "No model"], ["Experiment failed", "orders", "1 of 2 passed"]]);
  expect(unseen(news, [])).toHaveLength(4);
  expect(unseen(news, news.map(seenKey))).toEqual([]);
});

it("does not take what is read late for seen, nor an experiment that ended again", () => {
  const first = newsOf({ failed: [], experiments: [experiment("done", "completed", "2026-12-30T10:02:00.000Z")], feedback: [] }), seen = first.map(seenKey);
  // The run waited for a person for two days: its working time says nothing about its end.
  const waited = { key: "w", owner: "support", startedAt: "2026-12-28T10:00:00.000Z", durationMs: 5, run: { id: "w", threadId: "t", startedAt: "2026-12-28T10:00:00.000Z", endedAt: "2026-12-30T10:01:00.000Z" } } as never;
  expect(unseen(newsOf({ failed: [waited], experiments: [experiment("done", "completed", "2026-12-30T10:02:00.000Z")], feedback: [] }), seen)).toMatchObject([{ key: "run w", at: "2026-12-30T10:01:00.000Z" }]);
  expect(unseen(newsOf({ failed: [], experiments: [experiment("done", "completed", "2026-12-30T11:00:00.000Z")], feedback: [] }), seen)).toHaveLength(1);
});
