import { fail, limitOf, matchesScope, type JsonObject, type Page, type PageOptions, type StateQuery } from "@beavory/core";
import { graphAgentsAfter, graphAgentsBinding, graphRunsAfter, graphStepsAfter, graphPage, graphRunsBinding, graphStepsBinding } from "./cursor.js";
import type { StepEntry } from "./events.js";
import {
  claimGraphRun, finishGraphRun, graphRunAlreadyExists, graphRunNotFound, graphStepAlreadyExists, prepareGraphRun, renewGraphRun, stepGraphRun,
} from "./run-state.js";
import type { CreateGraphRun, GraphAgentRecord, GraphRun, GraphRunOutcome, GraphRunsQuery, GraphStepRecord, GraphStore } from "./store.js";

const DISPOSED = "Disposed";
const GRAPH_STORE_CLOSED = "Graph store closed";

/** In-process GraphStore for tests and development; runs are lost when the process exits. */
export class MemoryGraphStore implements GraphStore {
  readonly #runs = new Map<string, GraphRun>();
  readonly #steps = new Map<string, GraphStepRecord[]>();
  readonly #agents = new Map<string, GraphAgentRecord[]>();
  #closed = false;

  async create(run: CreateGraphRun): Promise<GraphRun> {
    this.#assertOpen();
    const stored = prepareGraphRun(run);
    const key = keyOf(stored.graphId, stored.runId);
    if (this.#runs.has(key)) graphRunAlreadyExists(stored.runId);
    this.#runs.set(key, stored);
    this.#steps.set(key, []);
    this.#agents.set(key, []);
    return stored;
  }

  async claim(graphId: string, runId: string, version: number, query?: StateQuery): Promise<GraphRun> {
    this.#assertOpen();
    return this.#save(claimGraphRun(this.#find(graphId, runId, query) ?? graphRunNotFound(runId), version));
  }

  async renew(graphId: string, runId: string, version: number): Promise<GraphRun> {
    this.#assertOpen();
    return this.#save(renewGraphRun(this.#find(graphId, runId) ?? graphRunNotFound(runId), version));
  }

  async step(graphId: string, runId: string, version: number, step: StepEntry<JsonObject>): Promise<GraphRun> {
    this.#assertOpen();
    const next = stepGraphRun(this.#find(graphId, runId) ?? graphRunNotFound(runId), version, step);
    const stored = this.#steps.get(keyOf(graphId, runId))!;
    if (stored.some(({ index }) => index === next.step.index)) graphStepAlreadyExists(runId, next.step.index);
    stored.push(next.step);
    this.#saveAgents(next.agents);
    return this.#save(next.run);
  }

  async finish(graphId: string, runId: string, version: number, outcome: GraphRunOutcome): Promise<GraphRun> {
    this.#assertOpen();
    const next = finishGraphRun(this.#find(graphId, runId) ?? graphRunNotFound(runId), version, outcome);
    this.#saveAgents(next.agents);
    return this.#save(next.run);
  }

  async get(graphId: string, runId: string, query?: StateQuery): Promise<GraphRun | null> {
    this.#assertOpen();
    return this.#find(graphId, runId, query) ?? null;
  }

  async list(query: GraphRunsQuery): Promise<Page<GraphRun>> {
    this.#assertOpen();
    const limit = limitOf(query.limit);
    const binding = graphRunsBinding(query);
    const after = graphRunsAfter(query, binding);
    // Newest first: descending by (createdAt, runId).
    const newer = (a: GraphRun, b: readonly [string, string]) =>
      a.createdAt === b[0] ? (a.runId > b[1] ? 1 : a.runId < b[1] ? -1 : 0) : a.createdAt > b[0] ? 1 : -1;
    const rows = [...this.#runs.values()]
      .filter((run) => run.graphId === query.graphId && (!query.status || run.status === query.status) && matchesScope(run.scope, query.scope))
      .filter((run) => !after || newer(run, after) < 0)
      .sort((a, b) => -newer(a, [b.createdAt, b.runId]));
    return graphPage(rows, limit, binding, (run) => [run.createdAt, run.runId]);
  }

  async steps(graphId: string, runId: string, query: StateQuery & PageOptions = {}): Promise<Page<GraphStepRecord>> {
    this.#assertOpen();
    const limit = limitOf(query.limit);
    const binding = graphStepsBinding(graphId, runId, query.scope);
    const after = graphStepsAfter(query, binding);
    if (!this.#find(graphId, runId, query)) return { items: [], nextCursor: null };
    const rows = this.#steps.get(keyOf(graphId, runId))!
      .filter((step) => after === null || step.index > after)
      .sort((a, b) => a.index - b.index);
    return graphPage(rows, limit, binding, (step) => step.index);
  }

  async agents(graphId: string, runId: string, query: StateQuery & PageOptions = {}): Promise<Page<GraphAgentRecord>> {
    this.#assertOpen();
    const limit = limitOf(query.limit);
    const binding = graphAgentsBinding(graphId, runId, query.scope);
    const after = graphAgentsAfter(query, binding);
    if (!this.#find(graphId, runId, query)) return { items: [], nextCursor: null };
    const text = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
    const compare = (a: readonly [number, string, string], b: readonly [number, string, string]) => a[0] - b[0] || text(a[1], b[1]) || text(a[2], b[2]);
    const rows = this.#agents.get(keyOf(graphId, runId))!
      .filter((agent) => !after || compare(positionOf(agent), after) > 0)
      .sort((a, b) => compare(positionOf(a), positionOf(b)));
    return graphPage(rows, limit, binding, positionOf);
  }

  async delete(graphId: string, runId: string, query?: StateQuery): Promise<boolean> {
    this.#assertOpen();
    if (!this.#find(graphId, runId, query)) return false;
    this.#runs.delete(keyOf(graphId, runId));
    this.#steps.delete(keyOf(graphId, runId));
    this.#agents.delete(keyOf(graphId, runId));
    return true;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#runs.clear();
    this.#steps.clear();
    this.#agents.clear();
  }

  #assertOpen(): void {
    if (this.#closed) fail(DISPOSED, GRAPH_STORE_CLOSED);
  }

  #find(graphId: string, runId: string, query?: StateQuery): GraphRun | undefined {
    const run = this.#runs.get(keyOf(graphId, runId));
    return run && matchesScope(run.scope, query?.scope) ? run : undefined;
  }

  #saveAgents(agents: readonly GraphAgentRecord[]): void {
    for (const agent of agents) {
      const key = keyOf(agent.graphId, agent.runId);
      this.#agents.set(key, [...this.#agents.get(key)!.filter(({ step, id }) => step !== agent.step || id !== agent.id), agent]);
    }
  }

  #save(run: GraphRun): GraphRun {
    this.#runs.set(keyOf(run.graphId, run.runId), run);
    return run;
  }
}

const positionOf = ({ step, stream, id }: GraphAgentRecord): [number, string, string] => [step, stream.startedAt, id];
const keyOf = (graphId: string, runId: string) => `${graphId}\u0000${runId}`;
