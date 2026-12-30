import {
  aggregateUsage, assertStorableJson, BeavoryError, errorInfo, fail, STREAM_STATUS, type Agent, type JsonObject, type Page, type Scope, type StreamStatus, type StreamRecord,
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
/** A longer backlog stays unlisted until there is room, and of runs that wait for longer than that the oldest are given up. */
const MAX_PENDING = 1_000;
const MAX_TRIES = 3;
/** How long a failed run may still be recovered, from its start. */
const RECOVERY_MS = 24 * 3_600_000;
/** Runs that started earlier and still wait, often for a person who never answers, take turns: so many a pass. */
const OLD_WAITING_MS = 3_600_000;
const MAX_OLD_CHECKS = 100;
const SCORER_TIMEOUT_MS = 5 * 60_000;
/** Of a reason or an error; more is a mistake, and some databases refuse it. */
const MAX_TEXT_CHARS = 100_000;
const INVALID_DATA = "InvalidData";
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
  /** Runs with a scorer that broke, which three passes try, or a score the store refused, and runs given up because too many wait to end or to be recovered. */
  errors: number;
  /** Runs left for the next pass, or more when the pass had no room to look for new ones. Runs that wait for over an hour count once a pass, which looks at 100 of them, finds that they ended; null when another pass is at work and this one did nothing. */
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
  /** What the next pass would have to look at if this one ended now. */
  readonly #pending: Map<string, Pending>;
  #scannedTo: string;
  /** New runs that found no room in `pending`. */
  #unlisted = 0;
  /** Runs this pass or an earlier one is done with. */
  readonly #handled: { id: string; at: string }[];
  readonly #walks = new Map<string, never>();
  /** Runs that still waited when this pass looked at them. */
  readonly #waiting = new Set<string>();
  #oldChecks = MAX_OLD_CHECKS;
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
      // A backlog is walked again only when it is needed.
      for (let listed = false; !listed;) {
        listed = this.#ready().length <= Math.min(this.#options.limit, MAX_PENDING - 1);
        if (listed) await this.#list();
        await this.#work();
        if (this.#ready().length) break;
      }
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

  #ready = () => [...this.#pending.values()].filter(({ waitsFor }) => !waitsFor);

  async #work(): Promise<void> {
    const old = new Date(Date.now() - OLD_WAITING_MS).toISOString();
    const work = [...this.#pending.values()].filter(({ id, waitsFor, at }) => !waitsFor || !this.#waiting.has(id) && (at > old || this.#oldChecks-- > 0)).values();
    const worker = async () => {
      for (const run of work) {
        this.#signal.throwIfAborted();
        await this.#look(run);
      }
    };
    // All of them end before the pass does, so nothing is written after it.
    const ended = await Promise.allSettled(Array.from({ length: this.#options.concurrency }, () => worker().catch((error) => {
      this.#lost.abort(error);
      throw error;
    })));
    for (const one of ended) if (one.status === "rejected") throw one.reason;
  }

  /** Adds the runs that started since the last pass. */
  async #list(): Promise<void> {
    const { scannedTo, scope } = this.#monitor, known = new Set([...this.#handled.map(({ id }) => id), ...this.#pending.keys()]);
    const settled = new Date(Date.now() - OVERLAP_MS).toISOString(), room = MAX_PENDING - this.#ready().length;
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
        const waitsFor = waitOf(status, at);
        if (!known.has(id) && waitsFor !== undefined && inSample(id, this.#options.sample)) found.push({ id, at, tries: 0, scorers: null, waitsFor });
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
    if (!inSample(run.id, this.#options.sample)) return this.#done(run);
    if (run.waitsFor) {
      const stream = await this.#trial.run(run.id, scope), waitsFor = stream ? waitOf(stream.status, run.at) : undefined;
      if (waitsFor === undefined) return this.#done(run);
      run = { ...run, waitsFor };
      // To the end, so that the old ones take turns.
      if (waitsFor) this.#pending.delete(run.id);
      this.#pending.set(run.id, run);
      if (waitsFor) {
        this.#waiting.add(run.id);
        return;
      }
    }
    if (this.#taken >= limit) return;
    this.#taken++;
    const stored = await this.#trial.readRun(run.id, scope, this.#walks);
    if (!stored?.outcome || !SCORED.includes(stored.status)) return this.#done(run);
    // A pass that crashed stored scores but not its position.
    const { items } = await store.listRunScores({ agentId: agent.id, streamId: run.id, limit: PAGE_LIMIT }), has = new Set(items.map(({ scorer }) => scorer));
    const left = scorers.filter(({ id }) => !has.has(id) && (run.scorers === null || run.scorers.includes(id)));
    if (!left.length) {
      this.#taken--;
      return this.#done(run);
    }
    const input = inputOf(agent, stored), settled = await Promise.all(left.map((scorer) => this.#score(scorer, input)));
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
    // Who deletes a conversation deletes its scores right after.
    if (rows.length && !await this.#trial.run(run.id, scope)) return this.#done(run);
    const refused = rows.length > 0 && await this.#save(rows);
    if (!broken.length && !refused) this.#scored++;
    else this.#errors++;
    if (broken.length && run.tries + 1 < MAX_TRIES) this.#pending.set(run.id, { ...run, tries: run.tries + 1, scorers: broken });
    else this.#done(run);
  }

  /** Whether the store refused a score. Its error is stored instead, or nothing when that is refused too; the other scores stay. */
  async #save(rows: EvalRunScore[]): Promise<boolean> {
    const refusal = (one: EvalRunScore[]) => this.#options.store.saveRunScores(one).then(() => null, (error) => {
      if (!BeavoryError.isInstance(error) || error.code !== INVALID_DATA) throw error;
      return error;
    });
    if (!await refusal(rows)) return false;
    let refused = false;
    for (const row of rows) {
      const error = await refusal([row]);
      if (!error) continue;
      refused = true;
      await refusal([{ ...row, score: null, passed: null, reason: null, error: storableError(errorInfo(error)) }]);
    }
    return refused;
  }

  async #score(scorer: Scorer, input: ScorerInput) {
    const late = AbortSignal.timeout(SCORER_TIMEOUT_MS);
    try {
      return (await settleScores([scorer], input, AbortSignal.any([this.#signal, late])))[0]!;
    } catch (error) {
      if (!late.aborted) throw error;
      this.#signal.throwIfAborted();
      return { score: null, usage: aggregateUsage([]), error: errorInfo(new Error(`Scorer ${scorer.id} gave no answer in ${SCORER_TIMEOUT_MS / 60_000} minutes`)) };
    }
  }

  #done({ id, at }: Pending): void {
    this.#pending.delete(id);
    this.#handled.push({ id, at });
  }

  async #finish(): Promise<void> {
    // Failed runs go first, then the oldest.
    const waiting = [...this.#pending.values()].filter(({ waitsFor }) => waitsFor).sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
    for (const run of waiting.slice(0, Math.max(0, waiting.length - MAX_PENDING))) {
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

/** What a run waits for before it can be scored: null for nothing, undefined when it never will be. */
function waitOf(status: StreamStatus, startedAt: string): Pending["waitsFor"] | undefined {
  if (SCORED.includes(status)) return null;
  if (!ENDED.includes(status)) return "end";
  return status === STREAM_STATUS.FAILED && Date.parse(startedAt) > Date.now() - RECOVERY_MS ? "recovery" : undefined;
}
const rank = ({ waitsFor, at }: Pending) => (waitsFor === "end" ? "1" : "0") + at;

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
    if (value !== null && JSON.stringify(value).length > MAX_TEXT_CHARS) fail(INVALID_DATA, `A reason or an error has more than ${MAX_TEXT_CHARS} characters`);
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
