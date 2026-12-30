import { Transport, HTTP_METHOD, type RequestOptions } from "../transport.js";
import { RESOURCE } from "./paths.js";
import type {
  ContinueExperimentOptions, CreateEvalCase, CreateEvalDataset, CreateFeedback, EvalAnswer, EvalCaseChanges, EvalCaseData, EvalComparisonData, EvalDatasetChanges, EvalDatasetData,
  EvalDatasetPageOptions, EvalDatasetsOptions, EvalExperimentData, EvalResultData, EvalResultsOptions, EvalRunScoreData, EvalRunScoresOptions, EvalScoreDayData, EvalScoreDaysOptions, Page, ScopedRequestOptions, StartExperimentOptions,
} from "../types.js";

const DATASETS = [RESOURCE.EVALS, RESOURCE.DATASETS] as const;
const CASES = [RESOURCE.EVALS, RESOURCE.CASES] as const;
const EXPERIMENTS = [RESOURCE.EVALS, RESOURCE.EXPERIMENTS] as const;
const SCORES = [RESOURCE.EVALS, RESOURCE.SCORES] as const;

/** The operations of `Evals` in `@beavory/evals`. An unknown id rejects with 404. */
export class EvalsClient {
  constructor(private readonly transport: Transport) { }
  readonly datasets = {
    /** The agent runs in the dataset's `scope`. */
    create: (dataset: CreateEvalDataset, options?: RequestOptions): Promise<EvalDatasetData> => this.write(HTTP_METHOD.POST, DATASETS, dataset, options),
    get: (id: string, options?: ScopedRequestOptions): Promise<EvalDatasetData> => this.read([...DATASETS, id], options),
    list: (options?: EvalDatasetsOptions): Promise<Page<EvalDatasetData>> => this.read(DATASETS, options),
    update: (id: string, changes: EvalDatasetChanges, options?: ScopedRequestOptions): Promise<EvalDatasetData> => this.write(HTTP_METHOD.PATCH, [...DATASETS, id], changes, options),
    /** Deletes its cases too; 409 `EvalConflict` while it has experiments. */
    delete: (id: string, options?: ScopedRequestOptions): Promise<void> => this.read([...DATASETS, id], options, HTTP_METHOD.DELETE),
  };
  readonly cases = {
    create: ({ datasetId, ...evalCase }: CreateEvalCase, options?: ScopedRequestOptions): Promise<EvalCaseData> =>
      this.write(HTTP_METHOD.POST, [...DATASETS, datasetId, RESOURCE.CASES], evalCase, options),
    /** A case that repeats a stored run of the dataset's agent. It copies what the run's user wrote and what tools gave; `expected` stays empty. */
    createFromRun: ({ datasetId, streamId }: { datasetId: string; streamId: string }, options?: ScopedRequestOptions): Promise<EvalCaseData> =>
      this.write(HTTP_METHOD.POST, [...DATASETS, datasetId, RESOURCE.CASES, RESOURCE.FROM_RUN], { streamId }, options),
    get: (id: string, options?: ScopedRequestOptions): Promise<EvalCaseData> => this.read([...CASES, id], options),
    list: ({ datasetId, ...options }: EvalDatasetPageOptions): Promise<Page<EvalCaseData>> => this.read([...DATASETS, datasetId, RESOURCE.CASES], options),
    update: (id: string, changes: EvalCaseChanges, options?: ScopedRequestOptions): Promise<EvalCaseData> => this.write(HTTP_METHOD.PATCH, [...CASES, id], changes, options),
    delete: (id: string, options?: ScopedRequestOptions): Promise<void> => this.read([...CASES, id], options, HTTP_METHOD.DELETE),
  };
  readonly scorers = {
    /** Those that datasets may name; the server's code defines them. */
    list: (options?: RequestOptions): Promise<EvalExperimentData["scorers"][number][]> => this.read([RESOURCE.EVALS, RESOURCE.SCORERS], options),
  };
  readonly experiments = {
    /** Resolves with the running experiment, which goes on on the server; read it with `get` until it ended or waits. */
    start: ({ datasetId, ...options }: StartExperimentOptions): Promise<EvalExperimentData> => this.write(HTTP_METHOD.POST, [...DATASETS, datasetId, RESOURCE.EXPERIMENTS], {}, options),
    get: (id: string, options?: ScopedRequestOptions): Promise<EvalExperimentData> => this.read([...EXPERIMENTS, id], options),
    list: ({ datasetId, ...options }: EvalDatasetPageOptions): Promise<Page<EvalExperimentData>> => this.read([...DATASETS, datasetId, RESOURCE.EXPERIMENTS], options),
    results: (id: string, options?: EvalResultsOptions): Promise<Page<EvalResultData>> => this.read([...EXPERIMENTS, id, RESOURCE.RESULTS], options),
    /** Keeps what a waiting result asked for on its case and continues; resolves with the running experiment. */
    answer: (id: string, answer: { resultId: string; answers: readonly EvalAnswer[] }, options?: ContinueExperimentOptions): Promise<EvalExperimentData> =>
      this.write(HTTP_METHOD.POST, [...EXPERIMENTS, id, RESOURCE.ANSWER], answer, options),
    /** Runs what has no result, a waiting or a broken one; resolves with the running experiment. */
    continue: (id: string, options?: ContinueExperimentOptions): Promise<EvalExperimentData> => this.write(HTTP_METHOD.POST, [...EXPERIMENTS, id, RESOURCE.CONTINUE], {}, options),
    /** Finished results stay; 409 `EvalConflict` while another process runs it. */
    cancel: (id: string, options?: ScopedRequestOptions): Promise<EvalExperimentData> => this.write(HTTP_METHOD.POST, [...EXPERIMENTS, id, RESOURCE.CANCEL], {}, options),
    /** Which cases got worse, and per criterion whether the difference is more than chance. */
    compare: (baselineId: string, id: string, options?: ScopedRequestOptions): Promise<EvalComparisonData> =>
      this.read([...EXPERIMENTS, id, RESOURCE.COMPARE], { ...options, baselineId }),
    delete: (id: string, options?: ScopedRequestOptions): Promise<void> => this.read([...EXPERIMENTS, id], options, HTTP_METHOD.DELETE),
  };
  /** The server scores the runs, on its own schedule. */
  readonly monitor = {
    /** Scores and feedback, of the newest run first. */
    scores: ({ scorer, ...options }: EvalRunScoresOptions): Promise<Page<EvalRunScoreData>> => this.read(SCORES, { ...options, scorer: scorer === null ? "" : scorer }),
    /** Per day and scorer. */
    summary: (options: EvalScoreDaysOptions): Promise<EvalScoreDayData[]> => this.read([...SCORES, RESOURCE.SUMMARY], options),
    /** Deletes the scores and the feedback of a run. */
    delete: ({ streamId }: { streamId: string }, options?: ScopedRequestOptions): Promise<void> => this.read([...SCORES, streamId], options, HTTP_METHOD.DELETE),
  };
  readonly feedback = {
    /** What a user thought of a run, one per run: a second one replaces it. */
    create: (feedback: CreateFeedback, options?: ScopedRequestOptions): Promise<EvalRunScoreData> => this.write(HTTP_METHOD.POST, [RESOURCE.EVALS, RESOURCE.FEEDBACK], feedback, options),
  };
  /** A request without a body: the options go into the query. */
  private read<T>(path: readonly string[], { signal, ...query }: RequestOptions & { baselineId?: string; scorer?: string } = {}, method: string = HTTP_METHOD.GET): Promise<T> {
    return this.transport.request(method, path, { signal, query });
  }
  private write<T>(method: string, path: readonly string[], fields: object, { signal, ...options }: RequestOptions = {}): Promise<T> {
    return this.transport.request(method, path, { signal, body: { ...fields, ...options } });
  }
}
