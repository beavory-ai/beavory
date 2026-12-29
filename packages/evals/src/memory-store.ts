import { fail, limitOf, matchesScope, type Page, type PageOptions, type Scope, type StateQuery } from "@beavory/core";
import { evalAfter, evalBinding, evalPage } from "./cursor.js";
import {
  addAnswers, alreadyExists, caseNotFound, changeCase, changeDataset, claimExperiment, datasetInUse, datasetNotFound, experimentNotFound, finishExperiment,
  prepareCase, prepareDataset, prepareExperiment, renewExperiment, resultId, saveResult,
} from "./store-state.js";
import type {
  CreateEvalCase, CreateEvalDataset, CreateEvalExperiment, EvalCaseChanges, EvalCasesQuery, EvalDatasetChanges, EvalDatasetsQuery, EvalExperimentOutcome,
  EvalExperimentsQuery, EvalResultsQuery, EvalStore, SaveEvalResult,
} from "./store.js";
import type { EvalCase, EvalDataset, EvalExperiment, EvalReplay, EvalResult } from "./types.js";

const DISPOSED = "Disposed";
const EVAL_STORE_CLOSED = "Eval store closed";
type Row = { id: string; createdAt: string; scope: Scope };

/** In-process EvalStore for tests and one-off checks; everything is lost when the process exits. */
export class MemoryEvalStore implements EvalStore {
  readonly #datasets = new Map<string, EvalDataset>();
  readonly #cases = new Map<string, EvalCase>();
  readonly #experiments = new Map<string, EvalExperiment>();
  readonly #results = new Map<string, EvalResult>();
  readonly #replays = new Map<string, EvalReplay>();
  #closed = false;

  async createDataset(dataset: CreateEvalDataset): Promise<EvalDataset> {
    return this.#insert(this.#datasets, prepareDataset(dataset));
  }
  async getDataset(id: string, query?: StateQuery): Promise<EvalDataset | null> {
    return this.#find(this.#datasets, id, query) ?? null;
  }
  async listDatasets(query: EvalDatasetsQuery = {}): Promise<Page<EvalDataset>> {
    return this.#list(this.#datasets, "datasets", query, ({ agentId }) => query.agentId === undefined || agentId === query.agentId, -1);
  }
  async updateDataset(id: string, changes: EvalDatasetChanges, query?: StateQuery): Promise<EvalDataset> {
    return this.#save(this.#datasets, changeDataset(this.#find(this.#datasets, id, query) ?? datasetNotFound(id), changes));
  }
  async deleteDataset(id: string, query?: StateQuery): Promise<boolean> {
    if (!this.#find(this.#datasets, id, query)) return false;
    if ([...this.#experiments.values()].some(({ datasetId }) => datasetId === id)) datasetInUse(id);
    for (const { id: caseId, datasetId } of this.#cases.values()) if (datasetId === id) this.#cases.delete(caseId);
    return this.#datasets.delete(id);
  }

  async createCase(evalCase: CreateEvalCase, query?: StateQuery): Promise<EvalCase> {
    return this.#insert(this.#cases, prepareCase(this.#find(this.#datasets, evalCase.datasetId, query) ?? datasetNotFound(evalCase.datasetId), evalCase));
  }
  async getCase(id: string, query?: StateQuery): Promise<EvalCase | null> {
    return this.#find(this.#cases, id, query) ?? null;
  }
  async listCases(query: EvalCasesQuery): Promise<Page<EvalCase>> {
    return this.#list(this.#cases, "cases", query, ({ datasetId }) => datasetId === query.datasetId, 1);
  }
  async updateCase(id: string, changes: EvalCaseChanges, query?: StateQuery): Promise<EvalCase> {
    return this.#save(this.#cases, changeCase(this.#find(this.#cases, id, query) ?? caseNotFound(id), changes));
  }
  async answerCase(id: string, answers: Parameters<EvalStore["answerCase"]>[1], query?: StateQuery): Promise<EvalCase> {
    return this.#save(this.#cases, addAnswers(this.#find(this.#cases, id, query) ?? caseNotFound(id), answers));
  }
  async deleteCase(id: string, query?: StateQuery): Promise<boolean> {
    return this.#find(this.#cases, id, query) ? this.#cases.delete(id) : false;
  }

  async createExperiment(experiment: CreateEvalExperiment): Promise<EvalExperiment> {
    if (!this.#find(this.#datasets, experiment.datasetId, { scope: experiment.scope })) datasetNotFound(experiment.datasetId);
    return this.#insert(this.#experiments, prepareExperiment(experiment));
  }
  async getExperiment(id: string, query?: StateQuery): Promise<EvalExperiment | null> {
    return this.#find(this.#experiments, id, query) ?? null;
  }
  async listExperiments(query: EvalExperimentsQuery): Promise<Page<EvalExperiment>> {
    return this.#list(this.#experiments, "experiments", query, ({ datasetId }) => datasetId === query.datasetId, -1);
  }
  async claimExperiment(id: string, version: number, query?: StateQuery): Promise<EvalExperiment> {
    return this.#save(this.#experiments, claimExperiment(this.#experiment(id, query), version));
  }
  async renewExperiment(id: string, version: number): Promise<EvalExperiment> {
    return this.#save(this.#experiments, renewExperiment(this.#experiment(id), version));
  }
  async saveResult(id: string, version: number, value: SaveEvalResult, replay: EvalReplay | null): Promise<{ experiment: EvalExperiment; result: EvalResult }> {
    const previous = this.#results.get(resultId(id, value.caseId, value.repetition)) ?? null;
    const saved = saveResult(this.#experiment(id), version, value, replay, previous);
    this.#replays.delete(saved.result.id);
    if (saved.replay) this.#replays.set(saved.result.id, saved.replay);
    return { experiment: this.#save(this.#experiments, saved.experiment), result: this.#save(this.#results, saved.result) };
  }
  async finishExperiment(id: string, version: number, outcome: EvalExperimentOutcome): Promise<EvalExperiment> {
    return this.#save(this.#experiments, finishExperiment(this.#experiment(id), version, outcome));
  }
  async deleteExperiment(id: string, query?: StateQuery): Promise<boolean> {
    if (!this.#find(this.#experiments, id, query)) return false;
    for (const { id: result, experimentId } of this.#results.values()) if (experimentId === id) {
      this.#results.delete(result);
      this.#replays.delete(result);
    }
    return this.#experiments.delete(id);
  }

  async getResult(id: string, query?: StateQuery): Promise<EvalResult | null> {
    return this.#find(this.#results, id, query) ?? null;
  }
  async listResults(query: EvalResultsQuery): Promise<Page<EvalResult>> {
    return this.#list(this.#results, "results", query, ({ experimentId, status }) =>
      experimentId === query.experimentId && (query.status === undefined || status === query.status), 1);
  }
  async getReplay(id: string): Promise<EvalReplay | null> {
    this.#assertOpen();
    return this.#replays.get(id) ?? null;
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const rows of [this.#datasets, this.#cases, this.#experiments, this.#results, this.#replays]) rows.clear();
  }

  #assertOpen(): void {
    if (this.#closed) fail(DISPOSED, EVAL_STORE_CLOSED);
  }
  #experiment(id: string, query?: StateQuery): EvalExperiment {
    return this.#find(this.#experiments, id, query) ?? experimentNotFound(id);
  }
  #find<T extends Row>(rows: Map<string, T>, id: string, query?: StateQuery): T | undefined {
    this.#assertOpen();
    const row = rows.get(id);
    return row && matchesScope(row.scope, query?.scope) ? row : undefined;
  }
  #insert<T extends Row>(rows: Map<string, T>, row: T): T {
    this.#assertOpen();
    if (rows.has(row.id)) alreadyExists(row.id);
    return this.#save(rows, row);
  }
  #save<T extends Row>(rows: Map<string, T>, row: T): T {
    rows.set(row.id, row);
    return row;
  }
  #list<T extends Row>(rows: Map<string, T>, list: Parameters<typeof evalBinding>[0], query: StateQuery & PageOptions, matches: (row: T) => boolean, direction: 1 | -1): Page<T> {
    this.#assertOpen();
    const limit = limitOf(query.limit), binding = evalBinding(list, query), after = evalAfter(query, binding);
    const compare = (a: readonly [string, string], b: readonly [string, string]) =>
      direction * (text(a[0], b[0]) || text(a[1], b[1]));
    const key = ({ createdAt, id }: T) => [createdAt, id] as const;
    const found = [...rows.values()]
      .filter((row) => matches(row) && matchesScope(row.scope, query.scope) && (!after || compare(key(row), after) > 0))
      .sort((a, b) => compare(key(a), key(b)));
    return evalPage(found, limit, binding);
  }
}
const text = (a: string, b: string): number => a === b ? 0 : a < b ? -1 : 1;
