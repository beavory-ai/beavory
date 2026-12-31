import type { Beavory } from "../beavory.js";
import type { BeavoryOptions } from "../types.js";
import { BeavoryServerError, SERVER_ERROR_CODE } from "../errors.js";
import { ErrorView } from "../http/error-view.js";
import { RuntimeRegistry } from "./runtime-registry.js";
import { SessionRegistry } from "./session-registry.js";
import { ThreadStateHub } from "./thread-state-hub.js";
import { ObserverPlugin } from "./observer-plugin.js";
import { PluginSwitch } from "./plugin-switch.js";

const contexts = new WeakMap<Beavory, RuntimeContext>();
const SHUT_DOWN_MESSAGE = "Beavory is shut down";

export class RuntimeContext {
  readonly registry: RuntimeRegistry;
  readonly errors: ErrorView;
  readonly plugins: PluginSwitch;
  readonly hub = new ThreadStateHub();
  readonly sessions: SessionRegistry;
  readonly initialization: Promise<void>;
  private closing = false;
  private disposal?: Promise<void>;
  private disposing = false;
  // Graph runs are aborted on shutdown and awaited, so each is stored as cancelled before the developer closes its store.
  private readonly graphRuns = new Set<Promise<unknown>>();
  private readonly graphShutdown = new AbortController();
  // Graph runs by graph and run id from the request on, so a route can stop one and wait until it is stored. Two requests
  // may name the same run; at most one of them starts it.
  private readonly activeGraphRuns = new Map<string, Set<ActiveGraphRun>>();
  constructor(options: BeavoryOptions<any, any, any, any>) {
    this.errors = new ErrorView(options.server?.exposeErrors);
    // A plugin may be what approves or audits: whom `auth` lets in as a user must not take it off for everyone.
    this.plugins = new PluginSwitch(options.server?.managePlugins ?? options.server?.auth === undefined);
    this.registry = new RuntimeRegistry(options);
    this.sessions = new SessionRegistry(this.registry, (id, session) => this.hub.attach(id, session),
      session => this.hub.remove(session), session => !this.hub.hasSubscribers(session));
    this.initialization = this.initialize();
    void this.initialization.catch(() => { });
  }
  private async initialize(): Promise<void> {
    try {
      for (const controller of this.registry.controllers.values()) {
        await controller.initialize();
        if (this.closing) return;
        await controller.plugins.attach(new ObserverPlugin(store => this.registry.records.set(controller.id, store), this.hub));
      }
      await this.registry.openStorage();
    } catch (error) {
      await this.registry.dispose().catch(() => { });
      throw error;
    }
  }
  async ready(): Promise<void> {
    if (this.closing) throw new BeavoryServerError(SERVER_ERROR_CODE.DISPOSED, SHUT_DOWN_MESSAGE);
    await this.initialization;
    if (this.closing) throw new BeavoryServerError(SERVER_ERROR_CODE.DISPOSED, SHUT_DOWN_MESSAGE);
  }
  /**
   * Runs the graph run `graphId`/`runId` with a signal that shutdown or `abortGraphRun()` aborts, and keeps it until it
   * settles. `run` calls `started` once the run has started (`graph.started`).
   */
  track<T>(graphId: string, runId: string, run: (signal: AbortSignal, started: () => void) => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new BeavoryServerError(SERVER_ERROR_CODE.DISPOSED, SHUT_DOWN_MESSAGE));
    const key = graphRunKey(graphId, runId);
    const started = Promise.withResolvers<boolean>(), settled = Promise.withResolvers<unknown>();
    void settled.promise.catch(() => { });
    const active = { controller: new AbortController(), started: started.promise, settled: settled.promise };
    const entries = this.activeGraphRuns.get(key) ?? new Set();
    this.activeGraphRuns.set(key, entries.add(active));
    const result = run(AbortSignal.any([this.graphShutdown.signal, active.controller.signal]), () => started.resolve(true));
    this.graphRuns.add(result);
    void result.finally(() => {
      this.graphRuns.delete(result);
      started.resolve(false);
      entries.delete(active);
      if (!entries.size && this.activeGraphRuns.get(key) === entries) this.activeGraphRuns.delete(key);
      settled.resolve(result);
    }).catch(() => { });
    return result;
  }
  /**
   * Stops a graph run of this runtime and resolves once it is stored; `false` if it is not running here. Rejects with the
   * run's error when the store did not take its end. A request for
   * the run that has not started it yet (it is still creating or claiming the run) is waited for, so the abort is not
   * lost; it cancels the run once started.
   */
  async abortGraphRun(graphId: string, runId: string, reason: unknown): Promise<boolean> {
    let aborted = false;
    await Promise.all([...this.activeGraphRuns.get(graphRunKey(graphId, runId)) ?? []].map(async active => {
      if (!await active.started) return;
      aborted = true;
      active.controller.abort(reason);
      await active.settled;
    }));
    return aborted;
  }
  shutdown(): Promise<void> {
    this.closing = true;
    // Asked again, as by a hook that a cancel in progress waits for: the Agents then stop waiting for that cancel.
    if (this.disposing) void this.registry.dispose().catch(() => { });
    return this.disposal ??= (async () => {
      // A string reason, so a cancelled run records it as its message, as an Agent does.
      this.graphShutdown.abort(SHUT_DOWN_MESSAGE);
      // Before the Agents, which running experiments use.
      await Promise.allSettled([...this.graphRuns, this.registry.evals?.close()]);
      await this.initialization.catch(() => { });
      this.hub.close();
      this.disposing = true;
      try { await this.registry.dispose(); }
      finally { this.sessions.clear(); }
    })();
  }
}

interface ActiveGraphRun { controller: AbortController; started: Promise<boolean>; settled: Promise<unknown> }
function graphRunKey(graphId: string, runId: string): string { return JSON.stringify([graphId, runId]); }

export function createRuntime(beavory: Beavory, options: BeavoryOptions<any, any, any, any>): void {
  contexts.set(beavory, new RuntimeContext(options));
}
export function runtimeFor(beavory: Beavory): RuntimeContext {
  const runtime = contexts.get(beavory);
  if (!runtime) throw new BeavoryServerError("InvalidConfiguration", "Expected a Beavory instance");
  return runtime;
}
