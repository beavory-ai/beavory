import {
  aggregateUsage, assertStorableJson, canonicalJson, fail, immutable, normalizeScope, randomIds, requireId, systemClock, type UsageSummary,
} from "@beavory/core";
import { createHash } from "node:crypto";
import { EVAL_ERROR_CODE, evalError } from "./errors.js";
import type {
  CreateEvalCase, CreateEvalDataset, CreateEvalExperiment, EvalCaseChanges, EvalDatasetChanges, EvalExperimentOutcome, SaveEvalResult,
} from "./store.js";
import {
  EVAL_EXPERIMENT_STATUS, EVAL_RESULT_STATUS,
  type EvalCase, type EvalDataset, type EvalExperiment, type EvalExperimentStatus, type EvalMonitor, type EvalMonitorPosition, type EvalProgress, type EvalReplay, type EvalResult, type EvalRunScore, type EvalScoreDay, type EvalSummary,
  type SavedApproval, type SavedToolResult,
} from "./types.js";

/** How long a `running` experiment, or the pass of a monitor, stays its process's after its last write. */
export const EVAL_LEASE_MS = 300_000;
// Fits a 32-bit INTEGER column with room for 2^30 writes.
const MAX_INITIAL_VERSION = 2 ** 30;
/** A longer result loses its messages, the arguments and outputs of its tools, and all of its replay but the usage; MongoDB takes 16 MB per document. */
export const MAX_RESULT_CHARS = 4_000_000;
/** Results that `continue` runs again. */
export const UNFINISHED: readonly (EvalResult["status"] | undefined)[] = [undefined, EVAL_RESULT_STATUS.WAITING, EVAL_RESULT_STATUS.ERROR];
/** Every running case and every result holds the case's content. */
const MAX_CASE_CHARS = 1_000_000;
/** The statuses a claim takes: a crashed or failed experiment continues, a waiting one was answered or is cancelled. A completed one only with errors. */
const CLAIMABLE: readonly EvalExperimentStatus[] = [EVAL_EXPERIMENT_STATUS.RUNNING, EVAL_EXPERIMENT_STATUS.WAITING, EVAL_EXPERIMENT_STATUS.FAILED];
const INVALID_DATA = "InvalidData";
const COUNT = { passed: "passed", failed: "failed", error: "errors", waiting: "waiting" } as const;

/*
 * Transitions shared by every EvalStore. A store reads the current record, calls one of these and writes the result
 * atomically; each check fails with EvalConflict, or InvalidData for data a store cannot keep, before anything changes.
 */

export function prepareDataset({ id, agentId, description, scorers, scope }: CreateEvalDataset): EvalDataset {
  const now = systemClock.now();
  return storable<EvalDataset>({
    id: requireId(id ?? randomIds.next("dataset"), "dataset id"), scope: normalizeScope(scope), agentId: requireId(agentId, "agent id"),
    description: description ?? null, scorers: scorers ?? [], createdAt: now, updatedAt: now,
  });
}
export const changeDataset = (dataset: EvalDataset, { description, scorers }: EvalDatasetChanges): EvalDataset =>
  storable<EvalDataset>({ ...dataset, ...given({ description, scorers }), updatedAt: systemClock.now() });

export function prepareCase({ scope }: EvalDataset, { id, datasetId, input, context, toolResults, approvals, expected, metadata }: CreateEvalCase): EvalCase {
  const now = systemClock.now();
  return storableCase({
    id: requireId(id ?? randomIds.next("case"), "case id"), datasetId, scope, input, context: context ?? null, toolResults: toolResults ?? [],
    approvals: approvals ?? [], expected: expected ?? {}, metadata: metadata ?? null, createdAt: now, updatedAt: now,
  });
}
export const changeCase = (evalCase: EvalCase, { input, context, toolResults, approvals, expected, metadata }: EvalCaseChanges): EvalCase =>
  storableCase({ ...evalCase, ...given({ input, context, toolResults, approvals, expected, metadata }), updatedAt: systemClock.now() });
export const addAnswers = (evalCase: EvalCase, answers: { toolResults: readonly SavedToolResult[]; approvals: readonly SavedApproval[] }): EvalCase =>
  changeCase(evalCase, { toolResults: [...evalCase.toolResults, ...answers.toolResults], approvals: [...evalCase.approvals, ...answers.approvals] });

export function prepareExperiment(experiment: CreateEvalExperiment): EvalExperiment {
  const now = systemClock.now(), usage = aggregateUsage([]);
  return storable<EvalExperiment>({
    ...experiment, id: requireId(experiment.id ?? randomIds.next("experiment"), "experiment id"), scope: normalizeScope(experiment.scope),
    status: EVAL_EXPERIMENT_STATUS.RUNNING, version: Math.floor(Math.random() * MAX_INITIAL_VERSION) + 1, leaseExpiresAt: leaseFrom(now),
    summary: { total: experiment.caseIds.length * experiment.repeat, passed: 0, failed: 0, errors: 0, waiting: 0, unchecked: 0, usage, judgeUsage: usage },
    error: null, createdAt: now, updatedAt: now, endedAt: null,
  });
}

export function claimExperiment<T extends EvalProgress>(experiment: T, version: number): T {
  if (experiment.status === EVAL_EXPERIMENT_STATUS.RUNNING && Date.parse(experiment.leaseExpiresAt!) > Date.parse(systemClock.now()))
    evalError(EVAL_ERROR_CODE.CONFLICT, `Experiment ${experiment.id} is running in another process, or was until ${experiment.leaseExpiresAt} at the latest`,
      { status: experiment.status, version: experiment.version, leaseExpiresAt: experiment.leaseExpiresAt });
  expectExperiment(experiment, version, experiment.summary.errors ? [...CLAIMABLE, EVAL_EXPERIMENT_STATUS.COMPLETED] : CLAIMABLE);
  return next({ ...experiment, status: EVAL_EXPERIMENT_STATUS.RUNNING, error: null, endedAt: null });
}

export function renewExperiment<T extends EvalProgress>(experiment: T, version: number): T {
  expectExperiment(experiment, version);
  return next(experiment);
}

/** `previous`: the stored result with the id of `resultId`, which must be waiting or broken. */
export function saveResult<T extends EvalProgress>(experiment: T, version: number, value: SaveEvalResult, replay: EvalReplay | null, previous: EvalResult | null) {
  expectExperiment(experiment, version);
  if (previous && !UNFINISHED.includes(previous.status))
    evalError(EVAL_ERROR_CODE.CONFLICT, `Result ${previous.id} is ${previous.status}`, { status: previous.status });
  let result: EvalResult = {
    ...value, id: resultId(experiment.id, value.caseId, value.repetition), experimentId: experiment.id, scope: experiment.scope,
    createdAt: previous?.createdAt ?? systemClock.now(),
  };
  let kept = value.status === EVAL_RESULT_STATUS.WAITING ? replay : null;
  if (JSON.stringify([result, kept]).length > MAX_RESULT_CHARS) {
    result = { ...result, messages: null, tools: result.tools.map((tool) => ({ ...tool, arguments: {}, output: null })) };
    kept = kept && { models: [], tools: [], unusedUsage: result.usage };
  }
  result = storable(result);
  let summary = experiment.summary;
  // A waiting result carries its usage on; what a broken one cost stays in the sum.
  if (previous) summary = { ...count(summary, previous, -1), ...(previous.status === EVAL_RESULT_STATUS.ERROR ? { usage: summary.usage, judgeUsage: summary.judgeUsage } : {}) };
  return { experiment: next({ ...experiment, summary: count(summary, result, 1) }), result, replay: kept && storable(kept) };
}

export function finishExperiment<T extends EvalProgress>(experiment: T, version: number, outcome: EvalExperimentOutcome): T {
  expectExperiment(experiment, version);
  return next({
    ...experiment, status: outcome.status, error: "error" in outcome ? outcome.error : null,
    endedAt: outcome.status === EVAL_EXPERIMENT_STATUS.WAITING ? null : systemClock.now(),
  });
}

export const resultId = (experimentId: string, caseId: string, repetition: number): string => `${part(experimentId)}:${part(caseId)}:${repetition}`;
/** So that `x` with case `y:c` and `x:y` with case `c` differ. */
const part = (id: string): string => id.replaceAll("%", "%25").replaceAll(":", "%3A");

export const monitorId = (agentId: string, scope: EvalMonitor["scope"]): string => createHash("sha256").update(canonicalJson([agentId, scope])).digest("hex");
/** `previous`: the stored monitor with the id of `monitorId`. Null while another pass holds it. */
export function claimMonitor(previous: EvalMonitor | null, { agentId, scope, since }: { agentId: string; scope: EvalMonitor["scope"]; since: string }): EvalMonitor | null {
  const now = systemClock.now();
  if (previous?.leaseExpiresAt && Date.parse(previous.leaseExpiresAt) > Date.parse(now)) return null;
  return nextMonitor(previous ?? { id: monitorId(agentId, scope), agentId, scope, version: 0, leaseExpiresAt: null, scannedTo: since, recent: [], pending: [], createdAt: now, updatedAt: now }, true);
}
export const renewMonitor = (monitor: EvalMonitor | null, id: string, version: number): EvalMonitor => nextMonitor(expectMonitor(monitor, id, version), true);
export const finishMonitor = (monitor: EvalMonitor | null, id: string, version: number, { scannedTo, recent, pending }: EvalMonitorPosition): EvalMonitor =>
  nextMonitor({ ...expectMonitor(monitor, id, version), scannedTo, recent, pending }, false);
function expectMonitor(monitor: EvalMonitor | null, id: string, version: number): EvalMonitor {
  if (monitor?.version !== version || monitor.leaseExpiresAt === null) evalError(EVAL_ERROR_CODE.CONFLICT, `Another pass took monitor ${id}`, { version: monitor?.version ?? null });
  return monitor!;
}
function nextMonitor(monitor: EvalMonitor, held: boolean): EvalMonitor {
  const now = systemClock.now();
  return storable({ ...monitor, version: monitor.version + 1, updatedAt: now, leaseExpiresAt: held ? leaseFrom(now) : null });
}

/** One per run and scorer, so that a second write replaces the first. */
export const runScoreId = (streamId: string, scorer: string | null): string => `${part(streamId)}:${scorer === null ? "feedback" : `scorer:${part(scorer)}`}`;
export const prepareRunScore = (score: EvalRunScore): EvalRunScore => storable(score);
/** The days as `summarizeRunScores` gives them; `scorer` is empty for feedback. */
export const scoreDays = (rows: readonly (Omit<EvalScoreDay, "scorer"> & { scorer: string })[]): EvalScoreDay[] =>
  rows.map(({ day, scorer, count, average, failed, errors }) => ({ day, scorer, count: Number(count), average, failed: Number(failed), errors: Number(errors) }))
    .sort((a, b) => (a.day + "\0" + a.scorer < b.day + "\0" + b.scorer ? -1 : 1)).map((row) => ({ ...row, scorer: row.scorer || null }));

export const datasetNotFound = (id: string): never => evalError(EVAL_ERROR_CODE.DATASET_NOT_FOUND, "Dataset not found: " + id);
export const caseNotFound = (id: string): never => evalError(EVAL_ERROR_CODE.CASE_NOT_FOUND, "Case not found: " + id);
export const experimentNotFound = (id: string): never => evalError(EVAL_ERROR_CODE.EXPERIMENT_NOT_FOUND, "Experiment not found: " + id);
export const alreadyExists = (id: string): never => evalError(EVAL_ERROR_CODE.CONFLICT, "Already exists: " + id);
export const datasetInUse = (id: string): never => evalError(EVAL_ERROR_CODE.CONFLICT, `Dataset ${id} has experiments; delete those first`);

function expectExperiment(experiment: EvalProgress, version: number, statuses: readonly EvalExperimentStatus[] = [EVAL_EXPERIMENT_STATUS.RUNNING]): void {
  if (experiment.version !== version || !statuses.includes(experiment.status))
    evalError(EVAL_ERROR_CODE.CONFLICT, `Experiment ${experiment.id} is ${experiment.status} at version ${experiment.version}`,
      { status: experiment.status, version: experiment.version });
}

/** The experiment after a write: a new version, and a fresh lease while it is `running`. */
function next<T extends EvalProgress>(experiment: T): T {
  const now = systemClock.now();
  return storable<T>({
    ...experiment, version: experiment.version + 1, updatedAt: now, leaseExpiresAt: experiment.status === EVAL_EXPERIMENT_STATUS.RUNNING ? leaseFrom(now) : null,
  });
}
const leaseFrom = (now: string): string => new Date(Date.parse(now) + EVAL_LEASE_MS).toISOString();

function count(summary: EvalSummary, result: EvalResult, sign: 1 | -1): EvalSummary {
  const key = COUNT[result.status];
  const unchecked = result.status === EVAL_RESULT_STATUS.PASSED && !result.checks.length && result.scores.every(({ passed }) => passed === null);
  return {
    ...summary, [key]: summary[key] + sign, unchecked: summary.unchecked + (unchecked ? sign : 0),
    usage: addUsage(summary.usage, result.usage, sign), judgeUsage: addUsage(summary.judgeUsage, result.judgeUsage, sign),
  };
}

/** The usage of both, or of the first without the second. */
export function addUsage(a: UsageSummary, b: UsageSummary, sign: 1 | -1 = 1): UsageSummary {
  const metrics = {} as UsageSummary["metrics"];
  for (const key of Object.keys(a.metrics) as (keyof typeof metrics)[]) {
    const x = a.metrics[key], y = b.metrics[key];
    const knownAttempts = x.knownAttempts + sign * y.knownAttempts, totalAttempts = x.totalAttempts + sign * y.totalAttempts;
    metrics[key] = {
      knownTotal: knownAttempts || !totalAttempts ? (x.knownTotal ?? 0) + sign * (y.knownTotal ?? 0) : null, knownAttempts, totalAttempts,
      coverage: knownAttempts === totalAttempts ? "complete" : knownAttempts ? "partial" : "unavailable",
    };
  }
  return { metrics };
}

const given = <T extends object>(changes: T): Partial<T> => Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) as Partial<T>;

/** An immutable copy of JSON every store can keep: InvalidData for U+0000, lone surrogates and what is not JSON. */
function storableCase(value: EvalCase): EvalCase {
  const evalCase = storable(value);
  if (JSON.stringify(evalCase).length > MAX_CASE_CHARS) fail(INVALID_DATA, `Case ${evalCase.id} is longer than ${MAX_CASE_CHARS} characters`);
  return evalCase;
}
function storable<T>(value: T): T {
  const copy = immutable(value) as T;
  assertStorableJson(copy);
  return copy;
}
