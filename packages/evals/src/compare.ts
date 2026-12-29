import { aggregateUsage, canonicalJson, fail, type UsageSummary } from "@beavory/core";
import { INVALID_CONFIGURATION } from "./errors.js";
import { resultsOf } from "./experiment-run.js";
import { addUsage } from "./store-state.js";
import type { EvalStore } from "./store.js";
import { EVAL_RESULT_STATUS, type EvalCaseContent, type EvalExperiment, type SavedToolResult } from "./types.js";

/** The name of the criterion that every result has; scorers have their id. */
const PASSED = "passed";
const SIGNIFICANCE = 0.05;
/** Up to so many differences every combination of signs is counted. */
const EXACT_DIFFERENCES = 16;
const RANDOM_FLIPS = 20_000;
/** Many cases take fewer flips, so that their number does not hold up the process. */
const FEWEST_FLIPS = 2_000;
const FLIPPED_CASES = 4_000_000;
const SEED = 0x9e3779b9;
/** Averages of equal scores may differ by rounding. */
const ROUNDING = 1e-9;

export type EvalVerdict = "better" | "worse" | "unclear";
export interface EvalSpread {
  average: number;
  lowest: number;
  highest: number;
  /** Results it is made of. */
  count: number;
}
export interface EvalComparison {
  baselineId: string;
  experimentId: string;
  /** "passed" first, then by scorer id. Averages over the compared cases. The verdict is null when the scorer changed. */
  criteria: { criterion: string; baseline: number; experiment: number; verdict: EvalVerdict | null }[];
  /** `toolResultsDiffer`: an equal call got another saved result. */
  cases: { caseId: string; toolResultsDiffer: boolean; criteria: { criterion: string; baseline: EvalSpread; experiment: EvalSpread }[] }[];
  /** Cases that pass less often than before, whatever the verdict. */
  worse: string[];
  /** Cases whose input, context or expectations changed; not compared. */
  changed: string[];
  added: string[];
  removed: string[];
  /** Cases with waiting, broken or missing results on one side; compared by their other results, if both sides have any. */
  unfinished: string[];
  /** How many results of the compared cases `usage` and `durationMs` add up. */
  results: { baseline: number; experiment: number };
  usage: { baseline: UsageSummary; experiment: UsageSummary };
  durationMs: { baseline: number; experiment: number };
}

interface CaseResults {
  /** What must be equal on both sides. */
  digests: Set<string>;
  toolResults: SavedToolResult[];
  scores: Map<string, number[]>;
  usage: UsageSummary;
  durationMs: number;
  count: number;
}

export async function compareExperiments(store: EvalStore, baseline: EvalExperiment, experiment: EvalExperiment): Promise<EvalComparison> {
  if (baseline.datasetId !== experiment.datasetId) fail(INVALID_CONFIGURATION, "Only experiments of one dataset can be compared");
  const before = await finishedCases(store, baseline.id), after = await finishedCases(store, experiment.id);
  const comparison: EvalComparison = {
    baselineId: baseline.id, experimentId: experiment.id, criteria: [], cases: [], worse: [], changed: [],
    added: experiment.caseIds.filter((id) => !baseline.caseIds.includes(id)), removed: baseline.caseIds.filter((id) => !experiment.caseIds.includes(id)), unfinished: [],
    results: { baseline: 0, experiment: 0 }, usage: { baseline: aggregateUsage([]), experiment: aggregateUsage([]) }, durationMs: { baseline: 0, experiment: 0 },
  };
  const sameScorers = sameScorersOf(baseline, experiment), pairs = new Map<string, { baseline: number; experiment: number }[]>();
  for (const caseId of baseline.caseIds.filter((id) => experiment.caseIds.includes(id))) {
    const sides = { baseline: before.get(caseId), experiment: after.get(caseId) };
    if ((sides.baseline?.count ?? 0) < baseline.repeat || (sides.experiment?.count ?? 0) < experiment.repeat) comparison.unfinished.push(caseId);
    if (!sides.baseline || !sides.experiment) continue;
    if (new Set([...sides.baseline.digests, ...sides.experiment.digests]).size > 1) {
      comparison.changed.push(caseId);
      continue;
    }
    const criteria: EvalComparison["cases"][number]["criteria"] = [];
    for (const criterion of [PASSED, ...sameScorers.keys()]) {
      const [old, now] = [sides.baseline.scores.get(criterion), sides.experiment.scores.get(criterion)];
      if (!old || !now) continue;
      const spreads = { baseline: spreadOf(old), experiment: spreadOf(now) }, averages = { baseline: spreads.baseline.average, experiment: spreads.experiment.average };
      criteria.push({ criterion, ...spreads });
      pairs.set(criterion, [...pairs.get(criterion) ?? [], averages]);
      if (criterion === PASSED && averages.experiment < averages.baseline - ROUNDING) comparison.worse.push(caseId);
    }
    comparison.cases.push({ caseId, toolResultsDiffer: toolResultsDiffer(sides.baseline.toolResults, sides.experiment.toolResults), criteria });
    for (const side of ["baseline", "experiment"] as const) {
      const { usage, durationMs, count } = sides[side]!;
      comparison.usage[side] = addUsage(comparison.usage[side], usage);
      comparison.durationMs[side] += durationMs;
      comparison.results[side] += count;
    }
  }
  // With another set of scorers "passed" means something else.
  const comparable = (criterion: string) => (criterion === PASSED
    ? baseline.scorers.length === experiment.scorers.length && sameScorers.size === baseline.scorers.length && [...sameScorers.values()].every(Boolean)
    : sameScorers.get(criterion)!);
  comparison.criteria = [PASSED, ...sameScorers.keys()].flatMap((criterion) => {
    const averages = pairs.get(criterion);
    if (!averages) return [];
    const differences = averages.map((pair) => pair.experiment - pair.baseline);
    return [{
      criterion, baseline: averageOf(averages.map((pair) => pair.baseline)), experiment: averageOf(averages.map((pair) => pair.experiment)),
      verdict: comparable(criterion) ? verdictOf(differences) : null,
    }];
  });
  return comparison;
}

/** The scorers both have, by id: whether they are described alike. */
function sameScorersOf(baseline: EvalExperiment, experiment: EvalExperiment): Map<string, boolean> {
  return new Map(baseline.scorers.flatMap((scorer) => {
    const other = experiment.scorers.find(({ id }) => id === scorer.id);
    return other ? [[scorer.id, canonicalJson(scorer) === canonicalJson(other)] as const] : [];
  }).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** What a comparison needs of the passed and failed results, by case. */
async function finishedCases(store: EvalStore, experimentId: string): Promise<Map<string, CaseResults>> {
  const cases = new Map<string, CaseResults>();
  for await (const { caseId, status, case: content, scores, usage, durationMs } of resultsOf(store, experimentId)) {
    if (!content || (status !== EVAL_RESULT_STATUS.PASSED && status !== EVAL_RESULT_STATUS.FAILED)) continue;
    const one = cases.get(caseId) ?? { digests: new Set(), toolResults: [], scores: new Map(), usage: aggregateUsage([]), durationMs: 0, count: 0 };
    cases.set(caseId, one);
    one.digests.add(digestOf(content));
    one.toolResults = content.toolResults;
    one.usage = addUsage(one.usage, usage);
    one.durationMs += durationMs;
    one.count++;
    for (const { scorer, score } of [{ scorer: PASSED, score: status === EVAL_RESULT_STATUS.PASSED ? 1 : 0 }, ...scores]) one.scores.set(scorer, [...one.scores.get(scorer) ?? [], score]);
  }
  return cases;
}
const digestOf = ({ input, context, expected }: EvalCaseContent): string => canonicalJson([input, context, expected]);

function toolResultsDiffer(before: readonly SavedToolResult[], after: readonly SavedToolResult[]): boolean {
  const byCall = (results: readonly SavedToolResult[]) => {
    const calls = new Map<string, unknown[]>();
    for (const { tool, arguments: args, anyArguments, output, error } of results) {
      const call = canonicalJson([tool, anyArguments ? null : args ?? null]);
      calls.set(call, [...calls.get(call) ?? [], error === undefined ? { output } : { error }]);
    }
    return calls;
  };
  const other = byCall(after);
  return [...byCall(before)].some(([call, values]) => other.has(call) && canonicalJson(values) !== canonicalJson(other.get(call)));
}

const averageOf = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
const spreadOf = (values: readonly number[]): EvalSpread => ({ average: averageOf(values), lowest: Math.min(...values), highest: Math.max(...values), count: values.length });

function verdictOf(differences: readonly number[]): EvalVerdict {
  if (signFlipPValue(differences) > SIGNIFICANCE) return "unclear";
  return averageOf(differences) > 0 ? "better" : "worse";
}

/**
 * How likely a total difference at least this large is when nothing really changed: then each case could as well have
 * differed the other way round. Two-sided; the same differences always give the same value.
 */
export function signFlipPValue(differences: readonly number[]): number {
  const given = differences.filter((difference) => Math.abs(difference) > ROUNDING);
  if (!given.length) return 1;
  const observed = Math.abs(given.reduce((sum, value) => sum + value, 0)) - ROUNDING;
  if (given.length <= EXACT_DIFFERENCES) {
    const combinations = 2 ** given.length;
    let extreme = 0;
    for (let signs = 0; signs < combinations; signs++)
      if (Math.abs(given.reduce((sum, value, index) => sum + ((signs >> index) & 1 ? value : -value), 0)) >= observed) extreme++;
    return extreme / combinations;
  }
  const random = randomFrom(SEED), flips = Math.max(FEWEST_FLIPS, Math.min(RANDOM_FLIPS, Math.floor(FLIPPED_CASES / given.length)));
  let extreme = 0;
  for (let flip = 0; flip < flips; flip++)
    if (Math.abs(given.reduce((sum, value) => sum + (random() < 0.5 ? value : -value), 0)) >= observed) extreme++;
  // The observed signs are one of the combinations, so it is never zero.
  return (extreme + 1) / (flips + 1);
}

/** mulberry32: small, and good enough to choose signs. */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}
