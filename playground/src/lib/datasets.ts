import type { AgentInfo, BeavoryClient, EvalAnswer, EvalCaseData, EvalComparisonData, EvalExperimentData, EvalResultData, JsonValue, ModelInfo, StartExperimentOptions } from "@beavory/client";
import { readSome } from "./read-all";

type Instructions = AgentInfo["instructions"];
type Expected = EvalCaseData["expected"];
type Waiting = EvalResultData["waitingFor"][number];
type Spread = EvalComparisonData["cases"][number]["criteria"][number]["baseline"];

/** The criterion that every result has; the others are scorers. */
export const PASSED = "passed";
const MAX_REPEAT = 1_000;

/** What a case asks, in one line. */
export function caseText(input: EvalCaseData["input"]): string {
  const text = typeof input === "string" ? input : input.findLast(({ role }) => role === "user")?.content.map(part => part.type === "text" ? part.text : `[${part.type}]`).join(" ") ?? "";
  return text.replace(/\s+/g, " ").trim();
}

/** A crashed server leaves its experiment running; it can go on once that server's hold on it has ended. */
export const stateOf = ({ status, leaseExpiresAt }: Pick<EvalExperimentData, "status" | "leaseExpiresAt">, now = Date.now()): string => status === "running" && leaseExpiresAt !== null && Date.parse(leaseExpiresAt) <= now ? "cut off" : status;

/** The newest experiments of these datasets. */
// shortcut: asks once for each dataset, until the server can list the experiments of all
export async function listExperiments(client: BeavoryClient, datasetIds: readonly string[], count: number): Promise<{ items: EvalExperimentData[]; more: boolean }> {
  const lists = await Promise.all(datasetIds.map(datasetId => readSome(options => client.evals.experiments.list({ datasetId, ...options }), count)));
  const items = lists.flatMap(({ items }) => items).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { items: items.slice(0, count), more: items.length > count || lists.some(({ nextCursor }) => nextCursor !== null) };
}

export const averagesOf = ({ criteria }: EvalComparisonData): Record<string, number> => Object.fromEntries(criteria.map(({ criterion, experiment }) => [criterion, experiment]));

const CHANGES = ["worse", "changed", "unfinished", "better", "same", "added", "removed"] as const;
export type Change = (typeof CHANGES)[number];
export interface ComparedCase { caseId: string; change: Change; toolResultsDiffer: boolean; criteria: Readonly<Record<string, { baseline: Spread; experiment: Spread }>> }
/** How far a case fell on the criterion where it fell most. */
const fall = ({ criteria }: ComparedCase): number => Math.max(0, ...Object.values(criteria).map(({ baseline, experiment }) => baseline.average - experiment.average));
/** Every case of both experiments, first those that somebody has to look at. */
export function compareRows({ cases, worse, changed, unfinished, added, removed }: EvalComparisonData): ComparedCase[] {
  const compared = new Set(cases.map(({ caseId }) => caseId));
  const alone = (change: Change, ids: readonly string[]) => ids.map((caseId): ComparedCase => ({ caseId, change, toolResultsDiffer: false, criteria: {} }));
  const both = cases.map(({ caseId, toolResultsDiffer, criteria }): ComparedCase => {
    const passed = criteria.find(({ criterion }) => criterion === PASSED);
    const change = worse.includes(caseId) ? "worse" : unfinished.includes(caseId) ? "unfinished" : passed && passed.experiment.average > passed.baseline.average ? "better" : "same";
    return { caseId, change, toolResultsDiffer, criteria: Object.fromEntries(criteria.map(({ criterion, baseline, experiment }) => [criterion, { baseline, experiment }])) };
  });
  const rows = [...alone("changed", changed), ...alone("unfinished", unfinished.filter(id => !compared.has(id) && !changed.includes(id))), ...both, ...alone("added", added), ...alone("removed", removed)];
  return rows.sort((a, b) => CHANGES.indexOf(a.change) - CHANGES.indexOf(b.change) || fall(b) - fall(a));
}

/** What the user says a tool gave, as they chose to write it: a text may look like JSON. An approval has its value. */
export type GivenAnswer = { as: "text" | "json" | "error"; text: string } | { value: JsonValue };
export function answersOf(waitingFor: readonly Waiting[], given: readonly GivenAnswer[]): EvalAnswer[] {
  return waitingFor.map((waiting, index): EvalAnswer => {
    const answer = given[index]!;
    if (waiting.kind === "tool") {
      const { as, text } = answer as Extract<GivenAnswer, { as: string }>, call = { tool: waiting.tool, arguments: waiting.arguments };
      return as === "error" ? { ...call, error: text } : { ...call, output: as === "json" ? parseJson(text, "The result") : text };
    }
    const { value } = answer as Extract<GivenAnswer, { value: JsonValue }>, { interruption, tool, arguments: args, payload } = waiting;
    return tool === null ? { interruption, payload, value } : { interruption, tool, ...(args ? { arguments: args } : {}), value };
  });
}

export const promptOf = ({ sections }: Instructions): string => sections.map(({ content }) => content).join("\n\n");
const sectionsOf = ({ sections }: Instructions) => JSON.stringify(sections.map(({ id, content }) => [id, content]));
export const samePrompt = (a: Instructions, b: Instructions): boolean => sectionsOf(a) === sectionsOf(b);

export interface RunChoices { prompt: string; model: ModelInfo | null; repeat: string }
/** `own` are the agent's instructions: a prompt that nobody changed is not another one. */
export function startOptions({ prompt, model, repeat }: RunChoices, own: Instructions): Omit<StartExperimentOptions, "datasetId"> {
  const times = Number(repeat);
  if (!Number.isInteger(times) || times < 1 || times > MAX_REPEAT) throw new Error(`Repetitions must be a whole number from 1 to ${MAX_REPEAT}`);
  // A listed model has more fields than its reference, which the server refuses.
  const chosen = model && { providerId: model.profile.providerId, modelId: model.profile.modelId };
  return { repeat: times, ...(chosen ? { model: chosen } : {}), ...(prompt === promptOf(own) ? {} : { instructions: prompt }) };
}

/** The expectations of a case as people write them: one text on each line, calls as JSON. */
export interface ExpectedForm { includes: string; excludes: string; notCalls: string; calls: string; answer: string }
export const expectedForm = ({ includes = [], excludes = [], notCalls = [], calls = [], answer }: Expected): ExpectedForm => ({
  includes: includes.join("\n"), excludes: excludes.join("\n"), notCalls: notCalls.join("\n"), calls: calls.length ? JSON.stringify(calls, null, 2) : "",
  answer: answer === undefined ? "" : typeof answer === "string" ? answer : JSON.stringify(answer, null, 2),
});
/** `before` is what the form was opened with, `now` what is stored: a field that nobody touched keeps its value, which one line may not be able to show. */
export function readExpected(form: ExpectedForm, before: Expected, now = before): Expected {
  const was = expectedForm(before), lines = (text: string) => text.split("\n").map(line => line.trim()).filter(Boolean);
  const read = {
    includes: lines, excludes: lines, notCalls: lines, answer: (text: string) => text.trim() && before.answer !== undefined && typeof before.answer !== "string" ? parseJson(text, "The model answer") : text,
    calls: (text: string) => {
      const calls = text.trim() ? parseJson(text, "The expected calls") : [];
      if (!Array.isArray(calls)) throw new Error('The expected calls must be a list, as [{ "tool": "name" }]');
      return calls;
    },
  };
  const fields = Object.entries(read).flatMap(([name, parse]) => {
    const key = name as keyof ExpectedForm, value = form[key] === was[key] ? now[key] : parse(form[key]);
    return value === undefined || value === "" || (Array.isArray(value) && !value.length) ? [] : [[key, value]];
  });
  return { ...now.callsInOrder === undefined ? {} : { callsInOrder: now.callsInOrder }, ...Object.fromEntries(fields) as Expected };
}

/** `items` without one of them for each that was taken off: equal ones count, because they are given in order. */
export function withoutEach<T>(items: readonly T[], takenOff: readonly unknown[]): T[] {
  const left = takenOff.map(item => JSON.stringify(item));
  return items.filter(item => { const at = left.indexOf(JSON.stringify(item)); if (at >= 0) left.splice(at, 1); return at < 0; });
}

export function parseJson(text: string, what: string): JsonValue {
  try { return JSON.parse(text) as JsonValue; }
  catch (cause) { throw new Error(`${what}: this is not valid JSON`, { cause }); }
}
