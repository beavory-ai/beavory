import { deleteThread, getThread, purgeThread } from "./state/thread-operations.js";
import {
  diagnostic as diagnosticHooks,
  ready as readyHooks,
  shutdown as shutdownHooks,
} from "./events/type.js";
import {
  requireId,
  fail,
  errorInfo,
  BeavoryError,
  type ErrorInfo,
} from "./errors.js";
import { immutable, randomIds } from "./helpers/json.js";
import { normalizeScope } from "./state/scope.js";
import { snapshotModelOptions } from "./models/options.js";
import type { StoredModelSelection, SessionRecord } from "./state/schema.js";

import { EventEnvelope, type EventContext } from "./events/definition.js";
import { PluginHost } from "./plugins/host.js";
import type { AttachedPlugin, Plugin } from "./plugins/context.js";
import type { Agent } from "./agent.js";
import { refOf, useModelSelection } from "./models/selection.js";
import type { Model } from "./models/profile.js";
import type { ModelAdapter, ModelProviderRegistration, ModelRef } from "./models/contract.js";
import { ModelRegistry } from "./models/registry.js";
import { STORAGE, StorageChoice, type AgentStorage } from "./state/storage.js";
import { guardStorage } from "./state/storage-errors.js";
import type { StorageBackend } from "./state/storage-ports.js";
import { recordMap, registerRecord, type RecordDefinition } from "./state/records.js";
import type { StreamStatus } from "./trace/records.js";
import { StateQueries } from "./state/queries.js";
import type { PageOptions, StateQuery, StreamsQuery } from "./state/schema.js";
import { canonicalJson } from "./state/commit.js";
import { Session, type SessionOptions } from "./session.js";
import { isModelAdapter } from "./models/stream.js";
import { toolRegistrations } from "./engine/runtime.js";
import { reserveId } from "./helpers/identity.js";

const MAX_DIAGNOSTICS = 100;

/** Carries its Agent's types, inferred from `new Controller({ agent })`, to its Sessions. */
export class Controller<A extends Agent<any, any, any> = Agent> {
  private readonly liveSessions = new Set<Session>();
  /** @internal */ forgetSession(session: Session): void {
    this.liveSessions.delete(session);
  }
  /** @internal A run or cancel on this Thread ended: input that waits for it in another Session than the run's own may start. */
  wake(threadId: string, status: StreamStatus | undefined, owner?: object): void {
    for (const session of this.liveSessions) if (session !== owner) session.wake(threadId, status);
  }
  /** @internal */ signalSession(
    threadId: string,
    owner?: { id: string },
  ): Session {
    this.requireReady();
    const sessions = [...this.liveSessions].filter((session) =>
      session.selectsSignalThread(threadId),
    );
    const owned = sessions.find((session) => session === owner);
    if (owned) return owned;
    if (sessions.length > 1)
      fail("SessionBusy", "Multiple live Sessions select signal Thread");
    if (!sessions[0])
      fail(
        "ThreadNotSelected",
        "Select the signal Thread in a live Session first",
      );
    return sessions[0];
  }
  readonly id: string;
  readonly agent: A;
  private readonly modelRegistry = new ModelRegistry();
  /** @internal */ readonly diagnostics: ErrorInfo[] = [];
  /** @internal */ readonly report = (
    error: ErrorInfo,
    context: EventContext = {},
  ): void => {
    this.diagnostics.push(error);
    if (this.diagnostics.length > MAX_DIAGNOSTICS) this.diagnostics.shift();
    // Copy only event identity, never execution services from the failing hook.
    const event = new EventEnvelope(
      diagnosticHooks,
      { error },
      {
        ...context,
        controllerId: this.id,
        agentId: this.agent.id,
      },
    );
    void this.hooks
      .dispatch(diagnosticHooks, event.payload, { ...event })
      .catch(() => { });
  };
  /** @internal */ readonly hooks: PluginHost;
  /** @internal Beavory hands its storage down here. */ readonly [STORAGE]: StorageChoice;
  /** @internal */ backend!: StorageBackend;
  /** @internal */ queries!: StateQueries;
  private phase:
    | "new"
    | "initializing"
    | "ready"
    | "failed"
    | "closing"
    | "closed" = "new";
  private initialization?: Promise<void>;
  private readonly initialPlugins: readonly Plugin[];
  private disposal?: Promise<void>;
  private readonly releaseId: () => void;
  private readonly providers = new Map<ModelProviderRegistration, () => void>();
  readonly plugins = {
    /** In the order their hooks run. */
    list: (): readonly AttachedPlugin[] => {
      this.requireReady();
      return this.hooks.list();
    },
    attach: async (plugin: Plugin): Promise<void> => {
      this.requireReady();
      await this.hooks.attach(plugin);
      this.syncProviders();
    },
    detach: async (id: string): Promise<void> => {
      this.requireReady();
      await this.hooks.detach(id);
      this.syncProviders();
    },
  };
  constructor(options: {
    id: string;
    agent: A;
    plugins?: readonly Plugin[];
    /** Where Sessions, Threads and runs are kept; without it that of the `Beavory` it is registered in, else memory. */
    storage?: AgentStorage;
    /** Record definitions every plugin and the server can use; plugins add theirs with `storage.records.define`. */
    records?: readonly RecordDefinition[];
  }) {
    this.id = requireId(options.id, "controller id");
    this.agent = options.agent;
    this[STORAGE] = new StorageChoice(options.storage);
    const model = this.agent.getModel();
    const records = recordMap();
    for (const definition of options.records ?? []) registerRecord(records, definition);
    this.hooks = new PluginHost({
      diagnostics: this.report,
      storage: () => {
        this.requireReady();
        return this.backend;
      },
      values: [
        {
          kind: "agent",
          id: this.agent.id,
          value: this.agent,
          version: 1,
          pluginId: this.agent.id,
          pluginVersion: 1,
          configurationId: null,
        },
        ...toolRegistrations(this.agent.id, this.agent.listTools()),
        ...[...records.values()].map((definition) => ({
          kind: "record",
          id: definition.namespace,
          value: definition,
          version: 1,
          pluginId: this.agent.id,
          pluginVersion: 1,
          configurationId: null,
        })),
        ...(isModelAdapter(model)
          ? [
            {
              kind: "provider",
              id: model.ref.providerId,
              version: 1,
              pluginId: this.agent.id,
              pluginVersion: 1,
              configurationId: model.ref.connectionId ?? null,
              value: {
                id: model.ref.providerId,
                create: (modelId: string) => {
                  const model = this.agent.getModel();
                  if (!isModelAdapter(model))
                    fail("MissingProvider", "Executable model is missing");
                  if (model.ref.modelId === modelId) return model;
                  if (model.withModel) return model.withModel(modelId);
                  fail(
                    "UnsupportedModelSelection",
                    "This adapter cannot select another model ID",
                  );
                },
              } satisfies ModelProviderRegistration,
            },
          ]
          : []),
      ],
    });
    this.initialPlugins = Object.freeze([...(options.plugins ?? [])]);
    this.releaseId = reserveId("Controller", this.id, this);
    try {
      this.agent.attachController(this);
    } catch (error) {
      this.releaseId();
      throw error;
    }
  }
  initialize(): Promise<void> {
    if (this.disposal)
      return Promise.reject(
        new BeavoryError("Disposed", "Controller is disposed"),
      );
    if (this.initialization) return this.initialization;
    this.phase = "initializing";
    this.initialization = (async () => {
      try {
        this.backend = guardStorage(await this[STORAGE].open());
        await this.hooks.initialize(this.initialPlugins);
        this.queries = new StateQueries(this.backend);
        this.syncProviders();
        this.phase = "ready";
        await this.hooks.dispatch(
          readyHooks,
          { agentId: this.agent.id },
          { controllerId: this.id, agentId: this.agent.id },
        );
      } catch (error) {
        this.report(errorInfo(error));
        this.phase = "failed";
        this.modelRegistry.dispose();
        await this.hooks.dispose();
        await this.backend?.close();
        throw error;
      }
    })();
    return this.initialization;
  }
  /** @internal */ requireReady(): void {
    if (this.disposal || this.phase !== "ready")
      fail(
        this.disposal || this.phase === "closed" || this.phase === "closing"
          ? "Disposed"
          : "ControllerNotReady",
        "Controller must be initialized and ready",
      );
  }
  private syncProviders(): void {
    const current = this.hooks
      .registrations()
      .filter((r) => r.kind === "provider")
      .map((r) => r.value as ModelProviderRegistration);
    for (const [provider, remove] of this.providers)
      if (!current.includes(provider)) {
        remove();
        this.providers.delete(provider);
      }
    for (const provider of current)
      if (!this.providers.has(provider))
        this.providers.set(
          provider,
          this.modelRegistry.registerProvider(provider),
        );
  }
  /** @internal */ resolveModel(value: ModelAdapter | Model | ModelRef | undefined): Model {
    this.requireReady();
    if (!value)
      fail(
        "MissingModel",
        "Select a model explicitly or configure an Agent default",
      );
    const ref = "ref" in value ? value.ref : value;
    requireId(ref.providerId, "provider id");
    requireId(ref.modelId, "model id");
    if (
      isModelAdapter(value) &&
      "profile" in value &&
      typeof value.profile === "function" &&
      "refreshProfile" in value &&
      typeof value.refreshProfile === "function"
    )
      return value as Model;
    return this.modelRegistry.get(ref);
  }
  /** @internal */ sessionModel(value: ModelAdapter | Model | ModelRef): {
    model: Model;
    stored: StoredModelSelection;
    adapter: ModelAdapter;
  } {
    const selected = this.sessionAdapter(value);
    this.modelRegistry.retain(selected.adapter);
    return { ...selected, model: this.resolveModel(selected.adapter) };
  }
  /** @internal Resolve a selection without retaining a connection or model handle. */
  sessionAdapter(value: ModelAdapter | Model | ModelRef): {
    stored: StoredModelSelection;
    adapter: ModelAdapter;
  } {
    const ref = "ref" in value ? value.ref : value;
    const adapter = isModelAdapter(value)
      ? value
      : this.modelRegistry.resolve(ref);
    const stored = immutable({
      ref: adapter.ref,
      ...(adapter.options
        ? { options: snapshotModelOptions(adapter.options) }
        : {}),
      ...(adapter.connection ? { connection: adapter.connection } : {}),
    });
    return { stored, adapter };
  }
  async createSession(options: SessionOptions = {}): Promise<Session<A>> {
    this.requireReady();
    if (options.threadId !== undefined) {
      requireId(options.threadId, "thread id");
      if (await this.backend.threads.get(options.threadId))
        fail(
          "RegistrationConflict",
          "Thread ID already exists: " + options.threadId,
        );
    }
    const id = requireId(options.id ?? randomIds.next("session"), "session id");
    if (await this.backend.sessions.get(id))
      fail("RegistrationConflict", "Session ID already exists: " + id);
    const selected = useModelSelection(
      options.model ?? this.agent.defaultModel,
      refOf(this.agent.defaultModel),
      (resolved) => this.sessionModel(resolved),
    ),
      now = this.agent.clock.now();
    const record: SessionRecord = immutable({
      id,
      agentId: this.agent.id,
      scope: normalizeScope(options.scope),
      metadata: options.metadata ?? {},
      selectedThreadId: options.threadId ?? null,
      selectedModel: selected.stored,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    });
    const session = Session.create(
      this,
      record,
      selected.model,
    );
    const thread = options.threadId === undefined
      ? undefined
      : await session.prepareInitialThread(options.threadId);
    this.requireReady();
    try {
      await this.backend.sessions.compareAndSet(record, 0);
    } catch (error) {
      // The Thread was never announced; remove it so the request can be retried.
      if (thread)
        await deleteThread(this, thread.id).then(() => purgeThread(this, thread.id)).catch(() => { });
      throw error;
    }
    this.requireReady();
    this.liveSessions.add(session);
    session.created(thread);
    return session;
  }
  async getSession(
    id: string,
    query: StateQuery = {},
  ): Promise<Session<A> | null> {
    this.requireReady();
    const record = await this.backend.sessions.get(id, query);
    if (!record) return null;
    if (record.agentId !== this.agent.id)
      fail("SessionAgentMismatch", "Session belongs to another Agent");
    const selected = this.sessionModel(record.selectedModel.ref);
    if (
      record.selectedModel.connection &&
      canonicalJson(record.selectedModel.connection) !==
      canonicalJson(selected.stored.connection ?? null)
    )
      fail("ModelContextIncompatible", "Session model connection changed");
    const thread = record.selectedThreadId
      ? await getThread(this, record.selectedThreadId, { scope: record.scope })
      : null;
    if (record.selectedThreadId && !thread)
      fail("ThreadNotFound", "Session selection is unavailable");
    this.requireReady();
    const session = Session.create(
      this,
      record,
      selected.model,
      thread,
    );
    await session.restoreState();
    this.requireReady();
    this.liveSessions.add(session);
    return session;
  }
  isReady(): boolean {
    return this.phase === "ready";
  }
  listSessions(query: StateQuery & PageOptions = {}) {
    this.requireReady();
    return this.backend.sessions.page({ ...query, agentId: this.agent.id });
  }
  /** Executions of this Agent across all Threads, newest first. */
  listStreams(query: Omit<StreamsQuery, "agentId"> = {}) {
    this.requireReady();
    return this.backend.executions.listStreams({ ...query, agentId: this.agent.id });
  }
  dispose(): Promise<void> {
    if (this.disposal) {
      this.agent.askAgain();
      return this.disposal;
    }
    this.disposal = (async () => {
      if (this.initialization) await this.initialization.catch(() => { });
      this.phase = "closing";
      const sessions = [...this.liveSessions].map((session) =>
        session.close(true),
      );
      try {
        await this.agent.shutdown();
        for (const result of await Promise.allSettled(sessions))
          if (result.status === "rejected")
            this.report(errorInfo(result.reason));
        await this.hooks.dispatch(
          shutdownHooks,
          {},
          { controllerId: this.id, agentId: this.agent.id },
        );
      } catch (error) {
        this.report(errorInfo(error));
      } finally {
        try {
          this.modelRegistry.dispose();
          await this.hooks.dispose();
          // Not awaited when a cancel is left: one of its hooks waits for this disposal. It still stores its end.
          const cancels = [...this.agent.canceling.values()].map(({ done }) => done);
          const closed = Promise.allSettled(cancels).then(() => this.backend?.close());
          if (!cancels.length) await closed;
        } finally {
          this.phase = "closed";
          this.liveSessions.clear();
          this.releaseId();
        }
      }
    })();
    return this.disposal;
  }
}
