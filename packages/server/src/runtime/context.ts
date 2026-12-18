import type { Tessar } from "../tessar.js";
import type { TessarOptions } from "../types.js";
import { TessarServerError, SERVER_ERROR_CODE } from "../errors.js";
import { RuntimeRegistry } from "./runtime-registry.js";
import { SessionRegistry } from "./session-registry.js";
import { ThreadStateHub } from "./thread-state-hub.js";
import { ObserverPlugin } from "./observer-plugin.js";

const contexts = new WeakMap<Tessar<any>, RuntimeContext>();

export class RuntimeContext {
  readonly registry: RuntimeRegistry;
  readonly hub = new ThreadStateHub();
  readonly sessions: SessionRegistry;
  readonly initialization: Promise<void>;
  private closing = false;
  private disposal?: Promise<void>;
  // Graph runs are aborted on shutdown and awaited, so each is stored as cancelled before the developer closes its store.
  private readonly graphRuns = new Set<Promise<unknown>>();
  private readonly graphShutdown = new AbortController();
  // Started graph runs by graph and run id, so a route can stop one and wait until it is stored.
  private readonly activeGraphRuns = new Map<string, { controller: AbortController; settled: Promise<void> }>();
  constructor(options: TessarOptions<any>) {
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
    } catch (error) {
      await this.registry.dispose().catch(() => { });
      throw error;
    }
  }
  async ready(): Promise<void> {
    if (this.closing) throw new TessarServerError(SERVER_ERROR_CODE.DISPOSED, "Tessar is shut down");
    await this.initialization;
    if (this.closing) throw new TessarServerError(SERVER_ERROR_CODE.DISPOSED, "Tessar is shut down");
  }
  /**
   * Runs a graph with a signal that shutdown or `abortGraphRun()` aborts, and keeps it until it settles.
   * `run` calls `started` once the run has its id, which makes it abortable.
   */
  track<T>(run: (signal: AbortSignal, started: (graphId: string, runId: string) => void) => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new TessarServerError(SERVER_ERROR_CODE.DISPOSED, "Tessar is shut down"));
    const controller = new AbortController();
    let key: string | undefined, settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const result = run(AbortSignal.any([this.graphShutdown.signal, controller.signal]), (graphId, runId) => {
      key = graphRunKey(graphId, runId);
      this.activeGraphRuns.set(key, { controller, settled });
    });
    this.graphRuns.add(result);
    void result.finally(() => {
      this.graphRuns.delete(result);
      if (key !== undefined && this.activeGraphRuns.get(key)?.controller === controller) this.activeGraphRuns.delete(key);
      settle();
    }).catch(() => { });
    return result;
  }
  /** Stops a graph run started in this runtime and resolves once it is stored; `false` if it is not running here. */
  async abortGraphRun(graphId: string, runId: string, reason: unknown): Promise<boolean> {
    const active = this.activeGraphRuns.get(graphRunKey(graphId, runId));
    if (!active) return false;
    active.controller.abort(reason);
    await active.settled;
    return true;
  }
  shutdown(): Promise<void> {
    this.closing = true;
    return this.disposal ??= (async () => {
      this.graphShutdown.abort(new TessarServerError(SERVER_ERROR_CODE.DISPOSED, "Tessar is shut down"));
      await Promise.allSettled(this.graphRuns);
      await this.initialization.catch(() => { });
      this.hub.close();
      try { await this.registry.dispose(); }
      finally { this.sessions.clear(); }
    })();
  }
}

function graphRunKey(graphId: string, runId: string): string { return JSON.stringify([graphId, runId]); }

export function createRuntime(tessar: Tessar<any>, options: TessarOptions<any>): void {
  contexts.set(tessar, new RuntimeContext(options));
}
export function runtimeFor(tessar: Tessar<any>): RuntimeContext {
  const runtime = contexts.get(tessar);
  if (!runtime) throw new TessarServerError("InvalidConfiguration", "Expected a Tessar instance");
  return runtime;
}
