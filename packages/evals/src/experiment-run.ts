import { aggregateUsage, BeavoryError, errorInfo, type Agent, type ErrorInfo, type ModelSelection } from "@beavory/core";
import { BeavoryEvalError } from "./errors.js";
import { caseNotFound, EVAL_LEASE_MS, resultId, UNFINISHED } from "./store-state.js";
import type { EvalExperimentOutcome, EvalStore, SaveEvalResult } from "./store.js";
import { EVAL_EXPERIMENT_STATUS, EVAL_RESULT_STATUS, type EvalExperiment, type EvalProgress, type EvalReplay, type EvalResult } from "./types.js";
import { runCase } from "./run-case.js";
import type { Scorer } from "./scorer.js";

const LEASE_RENEW_INTERVAL_MS = EVAL_LEASE_MS / 3;
/** A result may hold a long conversation. */
const RESULTS_PAGE_LIMIT = 50;
const INVALID_DATA = "InvalidData";

export interface ExperimentRunOptions {
  store: EvalStore;
  agent: Agent<any, any, any>;
  scorers: readonly Scorer[];
  model: ModelSelection;
  concurrency: number;
}

/** The one process that holds a `running` experiment: it runs what has no result yet and stores each result when it ends. */
export class ExperimentRun {
  readonly #options: ExperimentRunOptions;
  readonly #stop = new AbortController();
  #experiment: EvalExperiment;
  #cancelled = false;
  /** Each write needs the version the last one made. */
  #writes: Promise<unknown> = Promise.resolve();
  /** Resolves with the experiment as it ended; rejects when it could not go on. */
  readonly done: Promise<EvalExperiment>;

  constructor(experiment: EvalExperiment, options: ExperimentRunOptions, signal?: AbortSignal) {
    this.#experiment = experiment;
    this.#options = options;
    const cancel = () => this.cancel();
    if (signal?.aborted) cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    const renewal = setInterval(() => {
      this.#write((version) => options.store.renewExperiment(experiment.id, version)).catch((error) => {
        // Another process has it, or it was deleted. After any other failure the next renewal still comes in time.
        if (BeavoryEvalError.isInstance(error)) this.#stop.abort(error);
      });
    }, LEASE_RENEW_INTERVAL_MS);
    this.done = this.#run().finally(() => {
      clearInterval(renewal);
      signal?.removeEventListener("abort", cancel);
    });
    // `start` does not wait for it; the stored experiment has the error.
    this.done.catch(() => { });
  }

  cancel(): void {
    this.#cancelled = true;
    this.#stop.abort(new Error("The experiment was cancelled"));
  }

  /** Stops it so that `continue` can take it at once. */
  interrupt(reason: BeavoryError): void {
    this.#stop.abort(reason);
  }

  async #run(): Promise<EvalExperiment> {
    try {
      const work = await this.#work();
      const worker = async () => {
        for (const item of work) {
          this.#stop.signal.throwIfAborted();
          await this.#runOne(item);
        }
      };
      await Promise.all(Array.from({ length: this.#options.concurrency }, () => worker().catch((error) => {
        this.#stop.abort(error);
        throw error;
      })));
      this.#stop.signal.throwIfAborted();
      return await this.#finish({ status: this.#experiment.summary.waiting ? EVAL_EXPERIMENT_STATUS.WAITING : EVAL_EXPERIMENT_STATUS.COMPLETED });
    } catch (error) {
      if (this.#cancelled) return this.#finish({ status: EVAL_EXPERIMENT_STATUS.CANCELLED });
      // When this write fails too, the lease ends by itself.
      await this.#finish({ status: EVAL_EXPERIMENT_STATUS.FAILED, error: errorInfo(error) }).catch(() => { });
      throw error;
    }
  }

  /** What has no result, a waiting or a broken one, case by case. */
  async #work(): Promise<Iterable<{ caseId: string; repetition: number; waiting: boolean }>> {
    const { id, caseIds, repeat, summary } = this.#experiment, stored = new Map<string, EvalResult["status"]>();
    if (summary.passed + summary.failed + summary.errors + summary.waiting)
      for await (const result of resultsOf(this.#options.store, id)) stored.set(result.id, result.status);
    // One iterator for all workers, made as they take from it.
    return (function* () {
      for (const caseId of caseIds)
        for (let repetition = 0; repetition < repeat; repetition++) {
          const status = stored.get(resultId(id, caseId, repetition));
          if (UNFINISHED.includes(status)) yield { caseId, repetition, waiting: status === EVAL_RESULT_STATUS.WAITING };
        }
    })();
  }

  async #runOne({ caseId, repetition, waiting }: { caseId: string; repetition: number; waiting: boolean }): Promise<void> {
    const { store, agent, scorers, model } = this.#options, { id, scope, modelOptions, instructions, realTools } = this.#experiment;
    const evalCase = await store.getCase(caseId, { scope });
    if (!evalCase) return this.#save(broken(caseId, repetition, caught(() => caseNotFound(caseId))), null);
    const { result, replay } = await runCase({
      agent, evalCase, model, ...(modelOptions ? { modelOptions } : {}), instructions, realTools: new Set(realTools), scorers, scope,
      replay: waiting ? await store.getReplay(resultId(id, caseId, repetition)) : null, signal: this.#stop.signal,
    });
    await this.#save({ ...result, repetition }, replay);
  }

  async #save(result: SaveEvalResult, replay: EvalReplay | null): Promise<void> {
    const save = (value: SaveEvalResult, kept: EvalReplay | null) =>
      this.#write(async (version) => (await this.#options.store.saveResult(this.#experiment.id, version, value, kept)).experiment);
    try {
      await save(result, replay);
    } catch (error) {
      if (!BeavoryError.isInstance(error) || error.code !== INVALID_DATA) throw error;
      // Text no store can keep, such as U+0000 in a scorer's reason, costs this result only.
      await save({ ...broken(result.caseId, result.repetition, errorInfo(error)), usage: result.usage, judgeUsage: result.judgeUsage }, null);
    }
  }

  #finish(outcome: EvalExperimentOutcome): Promise<EvalExperiment> {
    return this.#write((version) => this.#options.store.finishExperiment(this.#experiment.id, version, outcome));
  }

  #write(write: (version: number) => Promise<EvalProgress>): Promise<EvalExperiment> {
    const written = this.#writes.then(async () => (this.#experiment = { ...this.#experiment, ...await write(this.#experiment.version) }));
    this.#writes = written.catch(() => { });
    return written;
  }
}

const broken = (caseId: string, repetition: number, error: ErrorInfo): SaveEvalResult => ({
  caseId, repetition, status: EVAL_RESULT_STATUS.ERROR, case: null, text: "", output: null, messages: null, tools: [], checks: [], scores: [], waitingFor: [],
  usage: aggregateUsage([]), judgeUsage: aggregateUsage([]), durationMs: 0, error,
});
function caught(run: () => never): ErrorInfo {
  try { return run(); } catch (error) { return errorInfo(error); }
}

/** Every result of an experiment. */
export const resultsOf = (store: EvalStore, experimentId: string): AsyncIterable<EvalResult> =>
  pagesOf((cursor) => store.listResults({ experimentId, limit: RESULTS_PAGE_LIMIT, cursor }));

/** Every item of a listing. */
export async function* pagesOf<T>(read: (cursor: string | undefined) => Promise<{ items: readonly T[]; nextCursor: string | null }>): AsyncIterable<T> {
  for (let cursor: string | undefined; ;) {
    const page = await read(cursor);
    yield* page.items;
    if (!page.nextCursor) return;
    cursor = page.nextCursor;
  }
}
