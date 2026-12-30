import {
  aggregateUsage, assertStorableJson, BeavoryError, errorInfo, STREAM_STATUS, type Agent, type JsonObject, type Page, type Scope, type StreamStatus, type StreamRecord,
} from "@beavory/core";
import { createHash } from "node:crypto";
import { BeavoryEvalError } from "./errors.js";
import { STREAM_NOT_FOUND, trialToolOf } from "./from-run.js";
import { messageValue, settleScores, trialAgent, type StoredRun, type TrialAgent } from "./run-case.js";
import type { Scorer, ScorerInput } from "./scorer.js";
import { EVAL_LEASE_MS, runScoreId } from "./store-state.js";
import type { EvalStore } from "./store.js";
import type { EvalMonitor, EvalMonitorPosition, EvalRunScore, EvalToolCall } from "./types.js";

const LEASE_RENEW_INTERVAL_MS = EVAL_LEASE_MS / 3;
/** Servers' clocks differ, so a run that started earlier may be listed later; the runs of the last minute are listed again. */
const OVERLAP_MS = 60_000;
/** A longer backlog stays unlisted until there is room, and of runs that do not end the oldest are given up. */
const MAX_PENDING = 1_000;
const MAX_TRIES = 3;
const PAGE_LIMIT = 200;
/** From here on feedback passes. */
const GOOD_FEEDBACK = 0.5;
/** Runs with an answer to score. */
const SCORED: readonly StreamStatus[] = [STREAM_STATUS.COMPLETED, STREAM_STATUS.STOPPED];
const ENDED: readonly StreamStatus[] = [...SCORED, STREAM_STATUS.FAILED, STREAM_STATUS.CANCELLED];

export interface RunMonitorOptions {
  agentId: string;
  /** Ids of scorers of this Evals. */
  scorers: readonly string[];
  /** The share of the runs to score, from 0 to 1; 1 by default. */
  sample?: number;
  /** How many runs this pass scores at most; 100 by default, at most 1000. */
  limit?: number;
  /** How many runs are scored at a time; 4 by default, at most 100. */
  concurrency?: number;
  /** Only for the first pass of this agent and scope: scores the runs that started from then on. By default from now on. */
  since?: string;
  /** Scores only the runs that match it. */
  scope?: Scope;
  /** Stops the pass; the next one goes on. */
  signal?: AbortSignal;
}
export interface EvalMonitorPass {
  /** Runs whose scorers all answered. */
  scored: number;
  /** Runs with a scorer that broke, which three passes try, and runs given up because they never ended. */
  errors: number;
  /** Runs left for the next pass; null when another pass is at work and this one did nothing. */
  remaining: number | null;
}
export interface CreateFeedback {
  streamId: string;
  /** From 0, bad, to 1, good. */
  score: number;
  /** At most 2000 characters. */
  comment?: string;
}

type Pending = EvalMonitorPosition["pending"][number];
type AnyAgent = Agent<any, any, any>;

interface MonitorPassOptions {
  store: EvalStore;
  agent: AnyAgent;
  scorers: readonly Scorer[];
  sample: number;
  limit: number;
  concurrency: number;
}

/** One pass over the stored runs of an agent. It holds the monitor's lease until `run` settles. */
export class MonitorPass {
  readonly #options: MonitorPassOptions;
  readonly #trial: TrialAgent;
  readonly #lost = new AbortController();
  readonly #signal: AbortSignal;
  #monitor: EvalMonitor;
  /** What the next pass would have to look at if this one ended now, oldest first. */
  readonly #pending: Map<string, Pending>;
  #scannedTo: string;
  /** New runs that found no room in `pending`. */
  #unlisted = 0;
  /** Runs this pass or an earlier one is done with. */
  readonly #handled: { id: string; at: string }[];
  #taken = 0;
  #scored = 0;
  #errors = 0;
  /** Each write needs the version the last one made. */
  #writes: Promise<unknown> = Promise.resolve();

  constructor(monitor: EvalMonitor, options: MonitorPassOptions, signal: AbortSignal) {
    this.#monitor = monitor;
    this.#options = options;
    this.#trial = trialAgent(options.agent);
    this.#signal = AbortSignal.any([signal, this.#lost.signal]);
    this.#pending = new Map(monitor.pending.map((one) => [one.id, one]));
    this.#scannedTo = monitor.scannedTo;
    this.#handled = [...monitor.recent];
  }

  async run(): Promise<EvalMonitorPass> {
    const renewal = setInterval(() => {
      this.#write((version) => this.#options.store.renewMonitor(this.#monitor.id, version)).catch((error) => {
        // Another pass has it. After any other failure the next renewal still comes in time.
        if (BeavoryEvalError.isInstance(error)) this.#lost.abort(error);
      });
    }, LEASE_RENEW_INTERVAL_MS);
    try {
      await this.#list();
      const work = [...this.#pending.values()].values();
      const worker = async () => {
        for (const run of work) {
          this.#signal.throwIfAborted();
          await this.#look(run);
        }
      };
      await Promise.all(Array.from({ length: this.#options.concurrency }, () => worker().catch((error) => {
        this.#lost.abort(error);
        throw error;
      })));
    } catch (error) {
      // When this write fails too, the lease ends by itself.
      await this.#finish().catch(() => { });
      throw error;
    } finally {
      clearInterval(renewal);
    }
    await this.#finish();
    return { scored: this.#scored, errors: this.#errors, remaining: this.#ready().length + this.#unlisted };
  }

  #ready = () => [...this.#pending.values()].filter(({ open }) => !open);

  /** Adds the runs that started since the last pass. */
  async #list(): Promise<void> {
    const waiting = this.#ready().length;
    // A backlog is walked again only when it is needed.
    if (waiting >= this.#options.limit) return;
    const { scannedTo, recent, scope } = this.#monitor, known = new Set([...recent.map(({ id }) => id), ...this.#pending.keys()]);
    const settled = new Date(Date.now() - OVERLAP_MS).toISOString(), room = MAX_PENDING - waiting;
    let found: Pending[] = [];
    // Newest first, so the oldest are kept.
    const trim = () => {
      this.#unlisted += Math.max(0, found.length - room);
      found = found.slice(-room);
    };
    walk: for (let cursor: string | undefined; ;) {
      this.#signal.throwIfAborted();
      const { items, nextCursor }: Page<StreamRecord> = await this.#trial.runs({ scope, limit: PAGE_LIMIT, cursor });
      for (const { id, startedAt: at, status } of items) {
        if (at < scannedTo) break walk;
        if (!known.has(id) && (SCORED.includes(status) || !ENDED.includes(status)) && inSample(id, this.#options.sample))
          found.push({ id, at, tries: 0, scorers: null, open: !ENDED.includes(status) });
      }
      trim();
      if (!nextCursor) break;
      cursor = nextCursor;
    }
    trim();
    const next = this.#unlisted && found[0]!.at < settled ? found[0]!.at : settled;
    if (next > scannedTo) this.#scannedTo = next;
    for (const run of found.reverse()) this.#pending.set(run.id, run);
  }

  async #look(run: Pending): Promise<void> {
    const { scope } = this.#monitor, { store, agent, scorers, limit } = this.#options;
    if (run.open) {
      const stream = await this.#trial.run(run.id, scope);
      if (stream && !ENDED.includes(stream.status)) return;
      if (!stream || !SCORED.includes(stream.status)) return this.#done(run);
      run = { ...run, open: false };
      this.#pending.set(run.id, run);
    }
    if (this.#taken >= limit) return;
    this.#taken++;
    const stored = await this.#trial.readRun(run.id, scope);
    if (!stored?.outcome || !SCORED.includes(stored.status)) return this.#done(run);
    // A pass that crashed stored scores but not its position.
    const { items } = await store.listRunScores({ agentId: agent.id, streamId: run.id, limit: PAGE_LIMIT }), has = new Set(items.map(({ scorer }) => scorer));
    const left = scorers.filter(({ id }) => !has.has(id) && (run.scorers === null || run.scorers.includes(id)));
    if (!left.length) {
      this.#taken--;
      return this.#done(run);
    }
    const settled = await settleScores(left, inputOf(agent, stored), this.#signal);
    const rows: EvalRunScore[] = [], broken: string[] = [];
    for (const [index, { score, usage, error: failure }] of settled.entries()) {
      const { id: scorer } = left[index]!, { score: value = null, passed = null, reason = null } = score ?? {};
      const row = { ...rowOf(stored.stream, scorer), usage }, error = failure ?? unstorable(reason);
      if (!error) {
        if (score) rows.push({ ...row, score: value, passed, reason });
        continue;
      }
      broken.push(scorer);
      if (run.tries + 1 >= MAX_TRIES) rows.push({ ...row, error: storableError(error) });
    }
    this.#signal.throwIfAborted();
    if (rows.length) await store.saveRunScores(rows);
    if (!broken.length) this.#scored++;
    else this.#errors++;
    if (broken.length && run.tries + 1 < MAX_TRIES) this.#pending.set(run.id, { ...run, tries: run.tries + 1, scorers: broken });
    else this.#done(run);
  }

  #done({ id, at }: Pending): void {
    this.#pending.delete(id);
    this.#handled.push({ id, at });
  }

  async #finish(): Promise<void> {
    const open = [...this.#pending.values()].filter((run) => run.open);
    for (const run of open.slice(0, Math.max(0, open.length - MAX_PENDING))) {
      this.#done(run);
      this.#errors++;
    }
    const pending = [...this.#pending.values()], recent = this.#handled.filter(({ at }) => at >= this.#scannedTo);
    await this.#write((version) => this.#options.store.finishMonitor(this.#monitor.id, version, { scannedTo: this.#scannedTo, recent, pending }));
  }

  #write(write: (version: number) => Promise<EvalMonitor>): Promise<unknown> {
    const written = this.#writes.then(async () => { this.#monitor = await write(this.#monitor.version); });
    this.#writes = written.catch(() => { });
    return written;
  }
}

/** Decided from the id, so that every pass and server decides alike. */
const inSample = (id: string, sample: number): boolean => createHash("sha256").update(id).digest().readUInt32BE() < sample * 2 ** 32;

/** What a scorer sees of a real run; it has no expectations. */
function inputOf(agent: AnyAgent, { input, context, outcome, stream, pluginStates }: StoredRun): ScorerInput {
  const tools = outcome!.tools.flatMap(({ id, toolName, arguments: args, status, output, result, error }): EvalToolCall[] => {
    if (status !== "succeeded" && status !== "failed" && status !== "denied") return [];
    const inner = trialToolOf(agent, toolName)?.storedCalls(pluginStates, id) ?? [];
    return [
      { toolName, arguments: args, status, output: status === "succeeded" ? output ?? messageValue(result) : null, error: error?.message ?? null, real: status !== "denied" },
      ...inner.map((call): EvalToolCall => ({
        toolName: call.tool, arguments: call.arguments as JsonObject, status: call.error === undefined ? "succeeded" : "failed", output: call.output ?? null, error: call.error ?? null, real: true,
      })),
    ];
  });
  const { text, output, messages, usage } = outcome!;
  return { input, context, expected: {}, metadata: null, text, output, messages: [...messages], tools, usage, durationMs: stream.durationMs ?? 0 };
}

const rowOf = ({ id: streamId, agentId, threadId, scope, startedAt }: StreamRecord, scorer: string | null): EvalRunScore => ({
  id: runScoreId(streamId, scorer), agentId, streamId, threadId, scope, scorer, score: null, passed: null, reason: null, usage: aggregateUsage([]), error: null, ranAt: startedAt,
  createdAt: new Date().toISOString(),
});
/** Text no store can keep, such as U+0000 in a reason, costs this score only. */
function unstorable(value: unknown) {
  try {
    assertStorableJson(value as never);
    return null;
  } catch (error) {
    return errorInfo(error);
  }
}
const storableError = (error: NonNullable<EvalRunScore["error"]>) => unstorable(error) ?? error;

export async function createFeedback(store: EvalStore, agents: readonly AnyAgent[], { streamId, score, comment }: CreateFeedback, scope: Scope | undefined): Promise<EvalRunScore> {
  for (const agent of agents) {
    const trial = trialAgent(agent), stream = trial.storesRuns() ? await trial.run(streamId, scope) : null;
    if (!stream) continue;
    const row: EvalRunScore = { ...rowOf(stream, null), score, passed: score >= GOOD_FEEDBACK, reason: comment || null };
    await store.saveRunScores([row]);
    return row;
  }
  throw new BeavoryError(STREAM_NOT_FOUND, "Stream not found: " + streamId);
}
