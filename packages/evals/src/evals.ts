import { BeavoryError, canonicalJson, fail, normalizeScope, type Agent, type Instruction, type JsonObject, type MemoryStorage, type ModelSelection, type Page, type Scope, type StateQuery } from "@beavory/core";
import { createHash } from "node:crypto";
import { compareExperiments, type EvalComparison } from "./compare.js";
import { EVAL_ERROR_CODE, evalError, INVALID_CONFIGURATION } from "./errors.js";
import { ExperimentRun, pagesOf } from "./experiment-run.js";
import { contentOfRun, trialToolOf } from "./from-run.js";
import { createFeedback, MonitorPass, type CreateFeedback, type EvalMonitorPass, type RunMonitorOptions } from "./monitor.js";
import { TRIAL, trialAgent } from "./run-case.js";
import type { Scorer } from "./scorer.js";
import { STORAGE, StorageChoice, type EvalStorage } from "./storage.js";
import { datasetNotFound, experimentNotFound } from "./store-state.js";
import type {
  CreateEvalCase, CreateEvalDataset, EvalCaseChanges, EvalCasesQuery, EvalDatasetChanges, EvalDatasetsQuery, EvalExperimentsQuery, EvalResultsQuery, EvalRunScoresQuery, EvalScoreDaysQuery, EvalStore,
} from "./store.js";
import { EVAL_RESULT_STATUS, type EvalCase, type EvalDataset, type EvalExperiment, type EvalResult, type EvalRunScore, type EvalScoreDay, type ScorerDescription } from "./types.js";
import { parseAnswers, parseCase, parseCaseChanges, parseDataset, parseDatasetChanges, parseFeedback, parseInstructions, type EvalAnswer } from "./validation.js";

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_REPEAT = 1;
const MAX_REPEAT = 1_000;
/** A server's callers choose it, and each case that runs is held in memory. */
const MAX_CONCURRENCY = 100;
const PAGE_LIMIT = 200;
const DEFAULT_MONITOR_LIMIT = 100;
/** A pass that is cut off is looked through again. */
const MAX_MONITOR_LIMIT = 1_000;
const DEFAULT_SUMMARY_MS = 30 * 24 * 60 * 60 * 1_000;
const DISPOSED = "Disposed";

type AnyAgent = Agent<any, any, any, any>;
export interface EvalsOptions<A extends AnyAgent = AnyAgent> {
  /** Where datasets, experiments and scores are kept; without it that of the `Beavory` it is registered in, else memory. */
  storage?: EvalStorage | MemoryStorage;
  /** The agents that datasets may test. */
  agents: readonly A[];
  scorers?: readonly Scorer[];
  /** By agent id: tools that run for real, by name or by Code Mode path. Keep it to tools that only read. No other tool runs. */
  realTools?: { readonly [K in A["id"]]?: readonly string[] };
}
export interface ContinueExperimentOptions {
  /** Only for an adapter that the agent cannot find again by its reference. */
  model?: ModelSelection;
  /** How many cases run at a time; 4 by default, at most 100. */
  concurrency?: number;
  /** Finds only a dataset or experiment that matches it. */
  scope?: Scope;
  /** Cancels the experiment. */
  signal?: AbortSignal;
}
export interface RunExperimentOptions extends ContinueExperimentOptions {
  datasetId: string;
  /** Instead of the agent's own. */
  model?: ModelSelection;
  modelOptions?: JsonObject;
  /** Instead of the agent's own. What plugins add stays. */
  instructions?: string | Instruction;
  /** How often each case runs; 1 by default, at most 1000. */
  repeat?: number;
}
type Paged<Q> = Omit<Q, "datasetId" | "experimentId">;

export class Evals<A extends AnyAgent = AnyAgent> {
  readonly agents: readonly A[];
  readonly datasets: {
    /** The agent runs in the dataset's `scope`. */
    create(dataset: CreateEvalDataset & { agentId: A["id"] }): Promise<EvalDataset>;
    get(id: string, query?: StateQuery): Promise<EvalDataset | null>;
    list(query?: EvalDatasetsQuery): Promise<Page<EvalDataset>>;
    update(id: string, changes: EvalDatasetChanges, query?: StateQuery): Promise<EvalDataset>;
    /** Deletes its cases too. `EvalConflict` while it has experiments. */
    delete(id: string, query?: StateQuery): Promise<boolean>;
  };
  readonly cases: {
    create(evalCase: CreateEvalCase, query?: StateQuery): Promise<EvalCase>;
    /** A case that repeats a stored run of the dataset's agent. It copies what the run's user wrote and what tools gave; `expected` stays empty. */
    createFromRun(run: { datasetId: string; streamId: string }, query?: StateQuery): Promise<EvalCase>;
    get(id: string, query?: StateQuery): Promise<EvalCase | null>;
    list(query: EvalCasesQuery): Promise<Page<EvalCase>>;
    update(id: string, changes: EvalCaseChanges, query?: StateQuery): Promise<EvalCase>;
    delete(id: string, query?: StateQuery): Promise<boolean>;
  };
  readonly scorers: {
    /** Those that datasets may name. */
    list(): Promise<ScorerDescription[]>;
  };
  readonly experiments: {
    /** Resolves when nothing is left to do, or when all that is left waits. Rejects when the experiment failed. */
    run(options: RunExperimentOptions): Promise<EvalExperiment>;
    /** Resolves with the running experiment. */
    start(options: RunExperimentOptions): Promise<EvalExperiment>;
    get(id: string, query?: StateQuery): Promise<EvalExperiment | null>;
    list(query: EvalExperimentsQuery): Promise<Page<EvalExperiment>>;
    results(id: string, query?: Paged<EvalResultsQuery>): Promise<Page<EvalResult>>;
    /** Keeps what a waiting result asked for on its case and continues; resolves with the running experiment. */
    answer(id: string, answer: { resultId: string; answers: readonly EvalAnswer[] }, options?: ContinueExperimentOptions): Promise<EvalExperiment>;
    /** Runs what has no result, a waiting or a broken one; resolves with the running experiment. */
    continue(id: string, options?: ContinueExperimentOptions): Promise<EvalExperiment>;
    /** Finished results stay. `EvalConflict` while another process runs it. */
    cancel(id: string, query?: StateQuery): Promise<EvalExperiment>;
    /** Which cases got worse, and per criterion whether the difference is more than chance. */
    compare(baselineId: string, id: string, query?: StateQuery): Promise<EvalComparison>;
    delete(id: string, query?: StateQuery): Promise<boolean>;
  };
  readonly monitor: {
    /** Scores the real runs of an agent that ended since the last pass, each once. Call it from a timer of your own. */
    run(options: RunMonitorOptions & { agentId: A["id"] }): Promise<EvalMonitorPass>;
    /** Scores and feedback, of the newest run first. */
    scores(query: EvalRunScoresQuery): Promise<Page<EvalRunScore>>;
    /** Per day and scorer; `since` is 30 days ago by default. */
    summary(query: Omit<EvalScoreDaysQuery, "since"> & { since?: string }): Promise<EvalScoreDay[]>;
    /** Deletes the scores and the feedback of a run. */
    delete(run: { streamId: string }, query?: StateQuery): Promise<boolean>;
  };
  readonly feedback: {
    /** What a user thought of a run, one per run: a second one replaces it. */
    create(feedback: CreateFeedback, query?: StateQuery): Promise<EvalRunScore>;
  };
  /** @internal Beavory hands its storage down here. */ readonly [STORAGE]: StorageChoice;
  readonly #store: EvalStore;
  readonly #scorers = new Map<string, Scorer>();
  readonly #realTools: Readonly<Record<string, readonly string[] | undefined>>;
  readonly #runs = new Map<string, ExperimentRun>();
  /** Stops the passes of monitors. */
  readonly #stop = new AbortController();
  /** Starts and continues that hold no run yet; `close` waits for them, or their experiments would stay `running`. */
  readonly #taking = new Set<Promise<unknown>>();
  #closed = false;

  constructor({ storage, agents, scorers = [], realTools = {} }: EvalsOptions<A>) {
    if (!Array.isArray(agents) || !agents.length) fail(INVALID_CONFIGURATION, "Evals needs agents");
    // An older core knows nothing of experiments and would run the tools.
    for (const agent of agents) if (!(TRIAL in agent)) fail(INVALID_CONFIGURATION, `Agent ${agent.id} comes from a version of @beavory/core that does not support evaluations`);
    if (new Set(agents.map(({ id }) => id)).size !== agents.length) fail(INVALID_CONFIGURATION, "Two agents have the same id");
    for (const id of Object.keys(realTools)) if (!agents.some((agent) => agent.id === id)) fail(INVALID_CONFIGURATION, `realTools names ${id}, which is not one of the agents`);
    for (const scorer of scorers) {
      if (this.#scorers.has(scorer.id)) fail(INVALID_CONFIGURATION, `Two scorers have the id ${scorer.id}`);
      this.#scorers.set(scorer.id, scorer);
    }
    this.agents = [...agents];
    this[STORAGE] = new StorageChoice(storage);
    const { store } = this[STORAGE];
    this.#store = store;
    this.#realTools = structuredClone(realTools) as Record<string, readonly string[]>;

    this.datasets = {
      create: async (dataset) => {
        this.#agent(dataset?.agentId);
        return store.createDataset(parseDataset(dataset));
      },
      get: (id, query) => store.getDataset(id, query),
      list: (query) => store.listDatasets(query),
      update: async (id, changes, query) => store.updateDataset(id, parseDatasetChanges(changes), query),
      delete: (id, query) => store.deleteDataset(id, query),
    };
    this.cases = {
      create: async (evalCase, query) => store.createCase(parseCase(evalCase), query),
      createFromRun: async ({ datasetId, streamId }, query) => {
        const { agentId } = await store.getDataset(datasetId, query) ?? datasetNotFound(datasetId);
        return store.createCase(parseCase({ datasetId, ...await contentOfRun(this.#agent(agentId), streamId, query?.scope) }), query);
      },
      get: (id, query) => store.getCase(id, query),
      list: (query) => store.listCases(query),
      update: async (id, changes, query) => store.updateCase(id, parseCaseChanges(changes), query),
      delete: (id, query) => store.deleteCase(id, query),
    };
    this.scorers = { list: async () => [...this.#scorers.values()].map(describe) };
    this.experiments = {
      run: async (options) => (await this.#take(this.#start(options))).run.done,
      start: async (options) => (await this.#take(this.#start(options))).experiment,
      get: (id, query) => store.getExperiment(id, query),
      list: (query) => store.listExperiments(query),
      results: (id, query) => store.listResults({ ...query, experimentId: id }),
      answer: (id, answer, options) => this.#take(this.#answer(id, answer, options)),
      continue: (id, options) => this.#take(this.#continue(id, options)),
      cancel: (id, query) => this.#cancel(id, query),
      compare: async (baselineId, id, query) => {
        const [baseline, experiment] = await Promise.all([baselineId, id].map(async (one) => await store.getExperiment(one, query) ?? experimentNotFound(one)));
        return compareExperiments(store, baseline!, experiment!);
      },
      delete: (id, query) => store.deleteExperiment(id, query),
    };
    this.monitor = {
      run: (options) => this.#take(this.#monitor(options)),
      scores: (query) => store.listRunScores(query),
      summary: async ({ since = new Date(Date.now() - DEFAULT_SUMMARY_MS).toISOString(), ...query }) => store.summarizeRunScores({ ...query, since: instant(since) }),
      delete: ({ streamId }, query) => store.deleteRunScores(streamId, query),
    };
    this.feedback = { create: async (feedback, query) => createFeedback(store, this.agents, parseFeedback(feedback), query?.scope) };
  }

  /** Stops the experiments this process runs, which `continue` takes up again, and passes of monitors, which the next one goes on with. The storage stays open: it is yours. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#stop.abort(new BeavoryError(DISPOSED, "Evals was closed during the pass; the next one goes on"));
    await Promise.allSettled(this.#taking);
    const runs = [...this.#runs.values()];
    for (const run of runs) run.interrupt(closedWhileRunning());
    await Promise.allSettled(runs.map(({ done }) => done));
  }

  #take<T>(taking: Promise<T>): Promise<T> {
    this.#taking.add(taking);
    const taken = () => this.#taking.delete(taking);
    taking.then(taken, taken);
    return taking;
  }

  async #start({ datasetId, model, modelOptions, instructions, repeat = DEFAULT_REPEAT, concurrency = DEFAULT_CONCURRENCY, scope, signal }: RunExperimentOptions) {
    this.#requireOpen();
    requireCount(repeat, "repeat", MAX_REPEAT);
    requireCount(concurrency, "concurrency", MAX_CONCURRENCY);
    const dataset = await this.#store.getDataset(datasetId, { scope }) ?? datasetNotFound(datasetId);
    const agent = this.#agent(dataset.agentId), given = instructions === undefined ? undefined : parseInstructions(instructions);
    const current = this.#describe(agent, dataset.scorers, given);
    const caseIds: string[] = [];
    for await (const { id } of pagesOf((cursor) => this.#store.listCases({ datasetId, limit: PAGE_LIMIT, cursor }))) caseIds.push(id);
    if (!caseIds.length) fail(INVALID_CONFIGURATION, `Dataset ${datasetId} has no cases`);
    const experiment = await this.#store.createExperiment({
      datasetId, agentId: agent.id, scope: dataset.scope, model: trialAgent(agent).model(model), modelOptions: modelOptions ?? null, instructions: given ?? agent.getInstructions(),
      ...current, repeat, caseIds,
    });
    return { experiment, run: this.#hold(experiment, agent, model ?? agent.getModel(), concurrency, signal) };
  }

  async #continue(id: string, options: ContinueExperimentOptions = {}, prepare?: (experiment: EvalExperiment) => Promise<unknown>): Promise<EvalExperiment> {
    this.#requireOpen();
    const { concurrency = DEFAULT_CONCURRENCY, scope, signal } = options;
    requireCount(concurrency, "concurrency", MAX_CONCURRENCY);
    const experiment = await this.#store.getExperiment(id, { scope }) ?? experimentNotFound(id);
    const agent = this.#agent(experiment.agentId), scorerIds = experiment.scorers.map((scorer) => scorer.id);
    // Instructions that were given to it stay, whatever the agent's own are now.
    const given = this.#describe(agent, scorerIds, experiment.instructions);
    const { agentDigest, scorers, realTools } = given.agentDigest === experiment.agentDigest ? given : this.#describe(agent, scorerIds);
    for (const [what, now, then] of [
      ["the agent's instructions or tools", agentDigest, experiment.agentDigest], ["its scorers", scorers, experiment.scorers], ["realTools", realTools, experiment.realTools],
    ] as const)
      if (canonicalJson(now) !== canonicalJson(then)) evalError(EVAL_ERROR_CODE.CHANGED, `Experiment ${id} cannot continue: ${what} changed since it started. Start a new one`);
    const model = this.#sameModel(agent, experiment, options.model);
    const claimed = await this.#store.claimExperiment(id, experiment.version, { scope });
    if (prepare) {
      try {
        await prepare(claimed);
      } catch (error) {
        // As it was. When this write fails too, the lease ends by itself.
        const { status, error: failure } = experiment;
        await this.#store.finishExperiment(id, claimed.version, status === "failed" ? { status, error: failure! } : { status: status === "completed" ? status : "waiting" }).catch(() => { });
        throw error;
      }
    }
    this.#hold(claimed, agent, model, concurrency, signal);
    return claimed;
  }

  async #monitor({ agentId, scorers: scorerIds, sample = 1, limit = DEFAULT_MONITOR_LIMIT, concurrency = DEFAULT_CONCURRENCY, since, scope, signal }: RunMonitorOptions): Promise<EvalMonitorPass> {
    this.#requireOpen();
    requireCount(limit, "limit", MAX_MONITOR_LIMIT);
    requireCount(concurrency, "concurrency", MAX_CONCURRENCY);
    if (!(sample >= 0 && sample <= 1)) fail(INVALID_CONFIGURATION, "sample must be a number from 0 to 1");
    const agent = this.#agent(agentId);
    if (!Array.isArray(scorerIds) || !scorerIds.length || new Set(scorerIds).size !== scorerIds.length) fail(INVALID_CONFIGURATION, "scorers must name one or more scorers, each once");
    const scorers = scorerIds.map((id) => this.#scorer(id)), from = instant(since ?? new Date().toISOString());
    if (!trialAgent(agent).storesRuns()) fail(INVALID_CONFIGURATION, `Agent ${agentId} stores no runs: it has no Controller`);
    signal?.throwIfAborted();
    const monitor = await this.#store.claimMonitor({ agentId, scope: normalizeScope(scope), since: from });
    if (!monitor) return { scored: 0, errors: 0, remaining: null };
    return new MonitorPass(monitor, { store: this.#store, agent, scorers, sample, limit, concurrency }, signal ? AbortSignal.any([signal, this.#stop.signal]) : this.#stop.signal).run();
  }

  async #answer(id: string, { resultId, answers: given }: { resultId: string; answers: readonly EvalAnswer[] }, options?: ContinueExperimentOptions): Promise<EvalExperiment> {
    const answers = parseAnswers(given), scope = options?.scope;
    const waiting = async () => {
      const result = await this.#store.getResult(resultId, { scope });
      if (result?.experimentId !== id) evalError(EVAL_ERROR_CODE.RESULT_NOT_FOUND, "Result not found: " + resultId);
      if (result!.status !== EVAL_RESULT_STATUS.WAITING) evalError(EVAL_ERROR_CODE.CONFLICT, `Result ${resultId} is ${result!.status}`, { status: result!.status });
      return result!;
    };
    await waiting();
    // Claimed first, so that an experiment that cannot continue leaves the case as it is. Another answer may have come before the claim.
    return this.#continue(id, options, async () => this.#store.answerCase((await waiting()).caseId, answers, { scope }));
  }

  async #cancel(id: string, query?: StateQuery): Promise<EvalExperiment> {
    const read = async () => await this.#store.getExperiment(id, query) ?? experimentNotFound(id);
    let experiment = await read();
    const run = this.#runs.get(id);
    if (run) {
      run.cancel();
      const ended = await run.done.catch(() => null);
      if (ended) return ended;
      // It failed before the cancel reached it.
      experiment = await read();
    }
    // A claim would take one with errors.
    if (experiment.status === "completed") evalError(EVAL_ERROR_CODE.CONFLICT, `Experiment ${id} is completed`, { status: experiment.status });
    const claimed = await this.#store.claimExperiment(id, experiment.version, query);
    return { ...claimed, ...await this.#store.finishExperiment(id, claimed.version, { status: "cancelled" }) };
  }

  #hold(experiment: EvalExperiment, agent: AnyAgent, model: ModelSelection, concurrency: number, signal?: AbortSignal): ExperimentRun {
    const scorers = experiment.scorers.map(({ id }) => this.#scorers.get(id)!);
    const run = new ExperimentRun(experiment, { store: this.#store, agent, scorers, model, concurrency }, signal);
    this.#runs.set(experiment.id, run);
    if (this.#closed) run.interrupt(closedWhileRunning());
    const release = () => {
      // After its lease ended this process may have taken the experiment again.
      if (this.#runs.get(experiment.id) === run) this.#runs.delete(experiment.id);
    };
    run.done.then(release, release);
    return run;
  }

  #agent(id: string): A {
    return this.agents.find((agent) => agent.id === id) ?? fail(INVALID_CONFIGURATION, `Agent ${id} is not one of the agents of Evals`);
  }

  #scorer(id: string): Scorer {
    return this.#scorers.get(id) ?? fail(INVALID_CONFIGURATION, `Scorer ${id} is not one of the scorers of Evals`);
  }

  /** What an experiment depends on, checked before any model call: a plugin's tools are known only now. */
  #describe(agent: AnyAgent, scorerIds: readonly string[], given?: Instruction): Pick<EvalExperiment, "agentDigest" | "tools" | "realTools" | "scorers"> {
    const definitions = trialAgent(agent).tools(), realTools = [...this.#realTools[agent.id] ?? []].sort();
    const paths = definitions.flatMap(({ name }) => trialToolOf(agent, name)?.paths ?? []);
    const tools = definitions.map(({ name }) => name).sort();
    for (const name of realTools) if (!tools.includes(name) && !paths.includes(name)) fail(INVALID_CONFIGURATION, `realTools names ${name}, which agent ${agent.id} does not have`);
    const scorers = scorerIds.map((id) => describe(this.#scorer(id)));
    const described = definitions.map(({ name, description, configurationId }) => [name, description, configurationId]).sort(([a], [b]) => (a! < b! ? -1 : 1));
    return { agentDigest: createHash("sha256").update(canonicalJson(given ? [given, described, "given"] : [agent.getInstructions(), described])).digest("hex"), tools, realTools, scorers };
  }

  #sameModel(agent: AnyAgent, { id, model }: EvalExperiment, given: ModelSelection | undefined): ModelSelection {
    let ref;
    try {
      ref = trialAgent(agent).model(given ?? model);
    } catch (error) {
      if (given !== undefined) throw error;
      return fail(INVALID_CONFIGURATION, `Agent ${agent.id} cannot find the model ${model.providerId}/${model.modelId} of experiment ${id} again; pass its adapter as model`);
    }
    if (canonicalJson(ref) !== canonicalJson(model)) fail(INVALID_CONFIGURATION, `Experiment ${id} runs with ${model.providerId}/${model.modelId}; start a new one for another model`);
    return given ?? model;
  }

  #requireOpen(): void {
    if (this.#closed) fail(DISPOSED, "Evals is closed");
  }
}

const describe = ({ id, min, judge }: Scorer): ScorerDescription => ({ id, min, judge });
const closedWhileRunning = () => new BeavoryError(DISPOSED, "Evals was closed while the experiment ran; continue it");

function instant(value: string): string {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time) ? fail(INVALID_CONFIGURATION, "since must be a date in ISO 8601") : new Date(time).toISOString();
}

function requireCount(value: number, name: string, most: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > most) fail(INVALID_CONFIGURATION, `${name} must be an integer from 1 to ${most}`);
}
