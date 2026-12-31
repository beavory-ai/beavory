import { expect, it } from "vitest";
import type { EvalComparisonData, EvalResultData } from "@beavory/client";
import { answersOf, averagesOf, caseText, compareRows, expectedForm, listExperiments, readExpected, promptOf, samePrompt, startOptions, stateOf, withoutEach } from "../src/lib/datasets";
import { readSome } from "../src/lib/read-all";

const spread = (average: number) => ({ average, lowest: average, highest: average, count: 1 });
const comparison = (values: Partial<EvalComparisonData>) => ({ baselineId: "b", experimentId: "e", criteria: [], cases: [], worse: [], changed: [], added: [], removed: [], unfinished: [], ...values }) as unknown as EvalComparisonData;
const own = { sections: [{ id: "a", content: "Be short." }, { id: "b", content: "Be exact." }] };

it("shows a case in one line: a text, the last thing the user wrote, or what they sent", () => {
  expect(caseText("Where is\n my order?")).toBe("Where is my order?");
  const user = (content: unknown[]) => ({ id: "m", role: "user", content });
  expect(caseText([user([{ type: "text", text: "First" }]), { id: "a", role: "assistant", content: [{ type: "text", text: "Hi" }] }, user([{ type: "text", text: "Second" }])] as never)).toBe("Second");
  expect(caseText([user([{ type: "image", mimeType: "image/png" }])] as never)).toBe("[image]");
  expect(caseText([])).toBe("");
});

it("gives the average of every scorer of one experiment", () => {
  expect(averagesOf(comparison({ criteria: [{ criterion: "passed", baseline: 1, experiment: 1, verdict: "unclear" }, { criterion: "polite", baseline: 0.5, experiment: 0.75, verdict: null }] }))).toEqual({ passed: 1, polite: 0.75 });
});

it("puts worse cases first, then what cannot be compared, then better ones", () => {
  const one = (caseId: string, before: number, after: number) => ({ caseId, toolResultsDiffer: false, criteria: [{ criterion: "passed", baseline: spread(before), experiment: spread(after) }] });
  const rows = compareRows(comparison({ cases: [one("same", 1, 1), one("better", 0, 1), one("worse", 1, 0), one("half", 1, 1)], worse: ["worse"], changed: ["changed"], unfinished: ["half", "alone"], added: ["new"], removed: ["old"] }));
  expect(rows.map(({ caseId, change }) => [caseId, change])).toEqual([["worse", "worse"], ["changed", "changed"], ["alone", "unfinished"], ["half", "unfinished"], ["better", "better"], ["same", "same"], ["new", "added"], ["old", "removed"]]);
  expect(rows[0]!.criteria.passed).toEqual({ baseline: spread(1), experiment: spread(0) });
});

it("answers a tool with exactly what was chosen, also a text that looks like JSON or an empty one", () => {
  const waiting = [{ kind: "tool", tool: "find", arguments: { id: 1 } }] as EvalResultData["waitingFor"], call = { tool: "find", arguments: { id: 1 } };
  expect(answersOf(waiting, [{ as: "text", text: "42" }])).toEqual([{ ...call, output: "42" }]);
  expect(answersOf(waiting, [{ as: "text", text: "" }])).toEqual([{ ...call, output: "" }]);
  expect(answersOf(waiting, [{ as: "json", text: "42" }])).toEqual([{ ...call, output: 42 }]);
  expect(answersOf(waiting, [{ as: "error", text: "Not found" }])).toEqual([{ ...call, error: "Not found" }]);
  expect(() => answersOf(waiting, [{ as: "json", text: "{" }])).toThrow("not valid JSON");
});
it("answers an approval of a tool by its arguments, and any other question by its payload", () => {
  const schema = { type: "boolean" }, asked = { kind: "approval", interruption: "approve", payload: { why: "x" }, responseJsonSchema: schema };
  expect(answersOf([{ ...asked, tool: "refund", arguments: { id: 1 } }, { ...asked, tool: null, arguments: null }] as never, [{ value: true }, { value: false }]))
    .toEqual([{ interruption: "approve", tool: "refund", arguments: { id: 1 }, value: true }, { interruption: "approve", payload: { why: "x" }, value: false }]);
});

it("sends a prompt only when it was changed", () => {
  expect(promptOf(own)).toBe("Be short.\n\nBe exact.");
  expect(startOptions({ prompt: promptOf(own), model: null, repeat: "1" }, own)).toEqual({ repeat: 1 });
  expect(startOptions({ prompt: "Be long.", model: { id: "p/m", name: "M", profile: { providerId: "p", modelId: "m", name: "M" } } as never, repeat: "3" }, own)).toEqual({ instructions: "Be long.", model: { providerId: "p", modelId: "m" }, repeat: 3 });
  for (const repeat of ["", "0", "1.5", "1001", "x"]) expect(() => startOptions({ prompt: "", model: null, repeat }, own)).toThrow("Repetitions");
  expect(samePrompt(own, { sections: [...own.sections] })).toBe(true);
  expect(samePrompt(own, { sections: [{ id: "default", content: promptOf(own) }] })).toBe(false);
});

it("reads the expectations back, and leaves what nobody touched as it was", () => {
  const expected = { includes: ["two\nlines"], excludes: ["sorry"], calls: [{ tool: "find", arguments: { id: 1 } }], callsInOrder: true, notCalls: ["refund"], answer: { total: 3 } };
  const form = expectedForm(expected);
  expect(readExpected(form, expected)).toEqual(expected);
  expect(readExpected({ ...form, excludes: " a \n\nb", notCalls: "", calls: "[]", answer: "" }, expected)).toEqual({ includes: ["two\nlines"], excludes: ["a", "b"], callsInOrder: true });
  expect(readExpected({ ...expectedForm({}), includes: "yes", answer: "42" }, {})).toEqual({ includes: ["yes"], answer: "42" });
  expect(() => readExpected({ ...form, calls: "{" }, expected)).toThrow("not valid JSON");
});
it("changes only the fields that were edited, whatever others changed since the form was opened", () => {
  const opened = { includes: ["a"] }, now = { includes: ["a", "b"], notCalls: ["refund"], callsInOrder: true };
  expect(readExpected({ ...expectedForm(opened), excludes: "z" }, opened, now)).toEqual({ includes: ["a", "b"], notCalls: ["refund"], callsInOrder: true, excludes: ["z"] });
});
it("keeps a structured model answer structured", () => {
  const before = { answer: { total: 3 } };
  expect(readExpected({ ...expectedForm(before), answer: '{ "total": 4 }' }, before)).toEqual({ answer: { total: 4 } });
  expect(() => readExpected({ ...expectedForm(before), answer: "four" }, before)).toThrow("The model answer: this is not valid JSON");
});
it("takes off one saved result, not every equal one", () => {
  const pending = { output: "pending" }, done = { output: "done" };
  expect(withoutEach([pending, pending, done], [{ output: "pending" }])).toEqual([pending, done]);
  expect(withoutEach([done], [pending])).toEqual([done]);
});
it("puts a case whose score fell most first among those that pass as before", () => {
  const one = (caseId: string, before: number, after: number) => ({ caseId, toolResultsDiffer: false, criteria: [{ criterion: "passed", baseline: spread(1), experiment: spread(1) }, { criterion: "polite", baseline: spread(before), experiment: spread(after) }] });
  expect(compareRows(comparison({ cases: [one("up", 0, 1), one("bit", 1, 0.9), one("fell", 1, 0)] })).map(({ caseId }) => caseId)).toEqual(["fell", "bit", "up"]);
});
it("sees that the server of a running experiment is gone", () => {
  const now = Date.parse("2026-12-30T10:00:00.000Z");
  expect(stateOf({ status: "running", leaseExpiresAt: "2026-12-30T10:00:01.000Z" }, now)).toBe("running");
  expect(stateOf({ status: "running", leaseExpiresAt: "2026-12-30T09:59:59.000Z" }, now)).toBe("cut off");
  expect(stateOf({ status: "completed", leaseExpiresAt: null }, now)).toBe("completed");
});
it("reads on when a server gives smaller pages than it was asked for", async () => {
  const all = Array.from({ length: 45 }, (_, index) => index), limits: number[] = [];
  const list = async ({ cursor = "0", limit }: { cursor?: string; limit: number }) => { limits.push(limit); const from = Number(cursor), end = from + Math.min(limit, 20); return { items: all.slice(from, end), nextCursor: end < all.length ? String(end) : null }; };
  expect(await readSome(list, 30)).toEqual({ items: all.slice(0, 30), nextCursor: "30" });
  expect(await readSome(list, 250)).toEqual({ items: all, nextCursor: null });
  expect(Math.max(...limits)).toBeLessThanOrEqual(100);
});
it("merges the experiments of several datasets, the newest first, and says when there are more", async () => {
  const stored: Record<string, string[]> = { a: ["2026-12-30", "2026-12-28"], b: ["2026-12-29"] };
  const client = { evals: { experiments: { list: async ({ datasetId, limit }: { datasetId: string; limit: number }) => ({ items: stored[datasetId]!.slice(0, limit).map(createdAt => ({ id: datasetId + createdAt, createdAt })), nextCursor: stored[datasetId]!.length > limit ? "more" : null }) } } } as never;
  const ids = async (count: number) => { const { items, more } = await listExperiments(client, ["a", "b"], count); return [items.map(({ id }) => id), more]; };
  expect(await ids(5)).toEqual([["a2026-12-30", "b2026-12-29", "a2026-12-28"], false]);
  expect(await ids(2)).toEqual([["a2026-12-30", "b2026-12-29"], true]);
  expect(await listExperiments(client, ["a"], 1)).toMatchObject({ items: [{ createdAt: "2026-12-30" }], more: true });
});
