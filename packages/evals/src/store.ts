import type { ErrorInfo, Page, PageOptions, Scope, StateQuery } from "@beavory/core";
import type {
  EvalCase, EvalCaseContent, EvalDataset, EvalExperiment, EvalMonitor, EvalMonitorPosition, EvalProgress, EvalReplay, EvalResult, EvalResultStatus, EvalRunScore, EvalScoreDay, SavedApproval, SavedToolResult,
} from "./types.js";

export interface CreateEvalDataset {
  id?: string;
  agentId: string;
  description?: string | null;
  scorers?: string[];
  scope?: Scope;
}
export type EvalDatasetChanges = Partial<Pick<EvalDataset, "description" | "scorers">>;
export type CreateEvalCase = { id?: string; datasetId: string; input: EvalCaseContent["input"] } & Partial<Omit<EvalCaseContent, "input">>;
export type EvalCaseChanges = Partial<EvalCaseContent>;
export type CreateEvalExperiment = { id?: string } & Pick<
  EvalExperiment,
  "datasetId" | "agentId" | "scope" | "model" | "modelOptions" | "instructions" | "tools" | "realTools" | "agentDigest" | "scorers" | "repeat" | "caseIds"
>;
export type SaveEvalResult = Omit<EvalResult, "id" | "experimentId" | "scope" | "createdAt">;
export type EvalExperimentOutcome = { status: "waiting" | "completed" | "cancelled" } | { status: "failed"; error: ErrorInfo };

export type EvalDatasetsQuery = { agentId?: string } & StateQuery & PageOptions;
export type EvalCasesQuery = { datasetId: string } & StateQuery & PageOptions;
export type EvalExperimentsQuery = { datasetId: string } & StateQuery & PageOptions;
export type EvalResultsQuery = { experimentId: string; status?: EvalResultStatus } & StateQuery & PageOptions;
/** `scorer: null` for users' feedback. */
export type EvalRunScoresQuery = { agentId: string; scorer?: string | null; passed?: boolean; streamId?: string } & StateQuery & PageOptions;
export type EvalScoreDaysQuery = { agentId: string; since: string } & StateQuery;

/**
 * Persistence for evaluations. Every write applies its rule from `store-state` to the stored record, atomically.
 * `claimExperiment`, `renewExperiment`, `saveResult` and `finishExperiment` compare-and-set on `version`, which starts at a
 * random value. A `scope` hides what does not match it: a read finds nothing and a write rejects as for an unknown id.
 * Datasets and experiments list newest first, cases and results oldest first, run scores by the newest run.
 */
export interface EvalStore {
  createDataset(dataset: CreateEvalDataset): Promise<EvalDataset>;
  getDataset(id: string, query?: StateQuery): Promise<EvalDataset | null>;
  listDatasets(query?: EvalDatasetsQuery): Promise<Page<EvalDataset>>;
  updateDataset(id: string, changes: EvalDatasetChanges, query?: StateQuery): Promise<EvalDataset>;
  /** Deletes its cases too. `EvalConflict` while it has experiments. */
  deleteDataset(id: string, query?: StateQuery): Promise<boolean>;

  createCase(evalCase: CreateEvalCase, query?: StateQuery): Promise<EvalCase>;
  getCase(id: string, query?: StateQuery): Promise<EvalCase | null>;
  listCases(query: EvalCasesQuery): Promise<Page<EvalCase>>;
  updateCase(id: string, changes: EvalCaseChanges, query?: StateQuery): Promise<EvalCase>;
  /** Adds saved results and approvals after those it has, so that two answers at once both stay. */
  answerCase(id: string, answers: { toolResults: readonly SavedToolResult[]; approvals: readonly SavedApproval[] }, query?: StateQuery): Promise<EvalCase>;
  deleteCase(id: string, query?: StateQuery): Promise<boolean>;

  createExperiment(experiment: CreateEvalExperiment): Promise<EvalExperiment>;
  getExperiment(id: string, query?: StateQuery): Promise<EvalExperiment | null>;
  listExperiments(query: EvalExperimentsQuery): Promise<Page<EvalExperiment>>;
  /** Takes a `waiting` or `failed` experiment, a `completed` one with errors, or a `running` one whose lease expired, for a new process. */
  claimExperiment(id: string, version: number, query?: StateQuery): Promise<EvalExperiment>;
  renewExperiment(id: string, version: number): Promise<EvalProgress>;
  /** Stores a result, replacing the waiting or broken one of its case and repetition, with the experiment's summary. `replay` is kept only while it waits. */
  saveResult(id: string, version: number, result: SaveEvalResult, replay: EvalReplay | null): Promise<{ experiment: EvalProgress; result: EvalResult }>;
  finishExperiment(id: string, version: number, outcome: EvalExperimentOutcome): Promise<EvalProgress>;
  /** Deletes its results too. */
  deleteExperiment(id: string, query?: StateQuery): Promise<boolean>;

  getResult(id: string, query?: StateQuery): Promise<EvalResult | null>;
  listResults(query: EvalResultsQuery): Promise<Page<EvalResult>>;
  getReplay(resultId: string): Promise<EvalReplay | null>;

  /** Takes the monitor of an agent and scope for one pass, making it at `since` the first time; null while another pass holds it. */
  claimMonitor(monitor: { agentId: string; scope: Scope; since: string }): Promise<EvalMonitor | null>;
  /** Compare-and-set on `version`, as is `finishMonitor`, which ends the pass. */
  renewMonitor(id: string, version: number): Promise<EvalMonitor>;
  finishMonitor(id: string, version: number, position: EvalMonitorPosition): Promise<EvalMonitor>;
  /** All or none; one with a stored id replaces it. */
  saveRunScores(scores: readonly EvalRunScore[]): Promise<void>;
  listRunScores(query: EvalRunScoresQuery): Promise<Page<EvalRunScore>>;
  /** Of the runs that started at `since` or later, by day and then by scorer, feedback first. */
  summarizeRunScores(query: EvalScoreDaysQuery): Promise<EvalScoreDay[]>;
  deleteRunScores(streamId: string, query?: StateQuery): Promise<boolean>;
  close(): Promise<void>;
}
