import {
  canonicalJson,
  decodeCursor,
  encodeCursor,
  fail,
  immutable,
  limitOf,
  matchesScope,
  normalizeScope,
  randomIds,
  requireId,
  systemClock,
  type JsonObject,
  type Page,
  type PageOptions,
  type StateQuery,
} from "@tessar/core";
import { GRAPH_ERROR_CODE, graphError } from "./errors.js";
import type { StepEntry } from "./events.js";
import {
  GRAPH_RUN_STATUS,
  type CreateGraphRun,
  type GraphRun,
  type GraphRunOutcome,
  type GraphRunStatus,
  type GraphRunsQuery,
  type GraphStepRecord,
  type GraphStore,
} from "./store.js";

const CURSOR_VERSION = 1;
const INVALID_CURSOR = "InvalidCursor";
const RUN_ID_KIND = "run";

/** In-process GraphStore for tests and development; runs are lost when the process exits. */
export class MemoryGraphStore implements GraphStore {
  readonly #runs = new Map<string, GraphRun>();
  readonly #steps = new Map<string, GraphStepRecord[]>();

  async create(run: CreateGraphRun): Promise<GraphRun> {
    requireId(run.graphId, "graph id");
    const runId = requireId(run.runId ?? randomIds.next(RUN_ID_KIND), "run id");
    const key = keyOf(run.graphId, runId);
    if (this.#runs.has(key)) graphError(GRAPH_ERROR_CODE.RUN_CONFLICT, "Run already exists: " + runId);
    const now = systemClock.now();
    const stored = immutable<GraphRun>({
      graphId: run.graphId, runId, scope: normalizeScope(run.scope), status: GRAPH_RUN_STATUS.RUNNING, version: 1,
      input: run.input, state: null, interrupts: [], checkpoint: null, error: null, createdAt: now, updatedAt: now,
    });
    this.#runs.set(key, stored);
    this.#steps.set(key, []);
    return stored;
  }

  async claim(graphId: string, runId: string, version: number, query?: StateQuery): Promise<GraphRun> {
    const run = this.#find(graphId, runId, query);
    if (!run) return graphError(GRAPH_ERROR_CODE.RUN_NOT_FOUND, "Run not found: " + runId);
    this.#expect(run, version, GRAPH_RUN_STATUS.SUSPENDED);
    return this.#save({ ...run, status: GRAPH_RUN_STATUS.RUNNING });
  }

  async step(graphId: string, runId: string, version: number, step: StepEntry<JsonObject>): Promise<GraphRun> {
    const run = this.#require(graphId, runId);
    this.#expect(run, version, GRAPH_RUN_STATUS.RUNNING);
    const record = immutable<GraphStepRecord>({
      graphId, runId, index: step.index, nodes: step.nodes, updates: step.updates as Record<string, JsonObject>,
      state: step.state, createdAt: systemClock.now(),
    });
    const saved = this.#save({ ...run, state: step.state });
    this.#steps.get(keyOf(graphId, runId))!.push(record);
    return saved;
  }

  async finish(graphId: string, runId: string, version: number, outcome: GraphRunOutcome): Promise<GraphRun> {
    const run = this.#require(graphId, runId);
    this.#expect(run, version, GRAPH_RUN_STATUS.RUNNING);
    if (outcome.status === GRAPH_RUN_STATUS.SUSPENDED)
      return this.#save({ ...run, status: outcome.status, state: outcome.state, interrupts: outcome.interrupts, checkpoint: outcome.checkpoint });
    if (outcome.status === GRAPH_RUN_STATUS.COMPLETED)
      return this.#save({ ...run, status: outcome.status, state: outcome.state, interrupts: [], checkpoint: null });
    return this.#save({ ...run, status: outcome.status, interrupts: [], checkpoint: null, error: outcome.error });
  }

  async get(graphId: string, runId: string, query?: StateQuery): Promise<GraphRun | null> {
    return this.#find(graphId, runId, query) ?? null;
  }

  async list(query: GraphRunsQuery): Promise<Page<GraphRun>> {
    const limit = limitOf(query.limit);
    const binding = canonicalJson({ graphId: query.graphId, status: query.status ?? null, scope: query.scope ?? {} });
    const after = cursorAfter(query, binding) as [string, string] | null;
    // Newest first: descending by (createdAt, runId).
    const newer = (a: GraphRun, b: readonly [string, string]) =>
      a.createdAt === b[0] ? (a.runId > b[1] ? 1 : a.runId < b[1] ? -1 : 0) : a.createdAt > b[0] ? 1 : -1;
    const rows = [...this.#runs.values()]
      .filter((run) => run.graphId === query.graphId && (!query.status || run.status === query.status) && matchesScope(run.scope, query.scope))
      .filter((run) => !after || newer(run, after) < 0)
      .sort((a, b) => -newer(a, [b.createdAt, b.runId]));
    return page(rows, limit, binding, (run) => [run.createdAt, run.runId]);
  }

  async steps(graphId: string, runId: string, query: StateQuery & PageOptions = {}): Promise<Page<GraphStepRecord>> {
    const limit = limitOf(query.limit);
    const binding = canonicalJson({ graphId, runId, scope: query.scope ?? {} });
    const after = cursorAfter(query, binding) as number | null;
    if (!this.#find(graphId, runId, query)) return { items: [], nextCursor: null };
    const rows = this.#steps.get(keyOf(graphId, runId))!.filter((step) => after === null || step.index > after);
    return page(rows, limit, binding, (step) => step.index);
  }

  async delete(graphId: string, runId: string, query?: StateQuery): Promise<boolean> {
    if (!this.#find(graphId, runId, query)) return false;
    this.#runs.delete(keyOf(graphId, runId));
    this.#steps.delete(keyOf(graphId, runId));
    return true;
  }

  async close(): Promise<void> {}

  #find(graphId: string, runId: string, query?: StateQuery): GraphRun | undefined {
    const run = this.#runs.get(keyOf(graphId, runId));
    return run && matchesScope(run.scope, query?.scope) ? run : undefined;
  }

  #require(graphId: string, runId: string): GraphRun {
    return this.#find(graphId, runId) ?? graphError(GRAPH_ERROR_CODE.RUN_NOT_FOUND, "Run not found: " + runId);
  }

  #expect(run: GraphRun, version: number, status: GraphRunStatus): void {
    if (run.version !== version || run.status !== status)
      graphError(GRAPH_ERROR_CODE.RUN_CONFLICT, `Run ${run.runId} is ${run.status} at version ${run.version}`, { status: run.status, version: run.version });
  }

  #save(run: GraphRun): GraphRun {
    const saved = immutable<GraphRun>({ ...run, version: run.version + 1, updatedAt: systemClock.now() });
    this.#runs.set(keyOf(run.graphId, run.runId), saved);
    return saved;
  }
}

const keyOf = (graphId: string, runId: string) => `${graphId}\u0000${runId}`;

function cursorAfter(options: PageOptions, binding: string): unknown {
  if (!options.cursor) return null;
  const cursor = decodeCursor(options.cursor);
  if (!cursor || cursor.v !== CURSOR_VERSION || cursor.binding !== binding) fail(INVALID_CURSOR, "Cursor belongs to another query");
  return cursor.after;
}

function page<T>(rows: readonly T[], limit: number, binding: string, key: (row: T) => unknown): Page<T> {
  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit ? encodeCursor({ v: CURSOR_VERSION, binding, after: key(items.at(-1)!) }) : null,
  };
}
