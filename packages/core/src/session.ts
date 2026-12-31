import { notifyObserver } from "./events/observer.js";
import {
  session as sessionHooks,
  thread as threadHooks,
  stream as streamHooks,
  stateChanged,
} from "./events/type.js";
import { StateView, stateTools, statusAfterError, type RuntimeState } from "./runtime-state.js";
import type { Controller } from "./controller.js";
import { Thread, type AgentThread, type ThreadStreamOptions } from "./thread.js";

import {
  EventEnvelope,
  type AnyEvent,
  type PayloadOf,
  type StreamEvent,
  type EventContext,
} from "./events/definition.js";
import { DISCARD_CAUSE, type DiscardCause } from "./events/payload-values.js";
import type { ExecutionReceipt } from "./events/type.js";
import type { z } from "zod";
import {
  requireCallOptions,
  isTarget,
  validateLimits,
  RECORD_KIND,
  type Agent,
  type AgentCallOptions,
  type AgentEvent,
  type AgentState,
  type CallArguments,
  type ContextInput,
  type ContinuationCallOptions,
  type InterruptAnswer,
  type StartInput,
} from "./agent.js";
import type { SendSignalOptions } from "./signal.js";
import type { StreamStatus, ToolExecutionRecord } from "./trace/records.js";
import {
  errorInfo,
  errorFromInfo,
  fail,
  requireId,
  type ErrorInfo,
} from "./errors.js";
import {
  immutable,
  type JsonObject,
} from "./helpers/json.js";
import { inputMessages } from "./messages/codec.js";
import { InputCapacity } from "./helpers/input-capacity.js";
import type { Model, ModelProfile } from "./models/profile.js";
import {
  mergeModelOptions,
  snapshotModelOptions,
  validateModelOptions,
} from "./models/options.js";
import type { ModelAdapter, ModelOptionsFor, ModelRef, ModelSelection } from "./models/contract.js";
import { useModelSelection } from "./models/selection.js";
import { HumanMessage, type MessageData } from "./messages/message.js";
import type { Scope, PageOptions, SessionRecord, StreamLimits, ThreadInfo } from "./state/schema.js";
import { canonicalJson } from "./state/commit.js";
import type { CreateThreadOptions } from "./state/threads.js";
import type { ForkOptions } from "./state/fork.js";
import type { HistoryOptions } from "./state/queries.js";
import type { Stream } from "./engine/delivery.js";
import { STREAM_STATUS, TERMINAL_STREAM_STATUSES, TOOL_OUTCOME_UNKNOWN } from "./trace/records.js";
import { aggregateUsage } from "./trace/usage.js";
import { requireCancelReason } from "./engine/abort.js";
import { admitContext } from "./engine/execution-context.js";
import { requireSchema } from "./helpers/schema-data.js";
import { retryPosition } from "./engine/resume.js";
import {
  createThread,
  prepareThread,
  getThread,
  listThreads,
  renameThread,
  forkThread,
  deleteThread,
  purgeThread,
} from "./state/thread-operations.js";

const ERROR_CODE = {
  OWNER_ACTIVE: "OwnerActive",
  THREAD_NOT_SELECTED: "ThreadNotSelected",
  SESSION_BUSY: "SessionBusy",
  CANCELLED: "Cancelled",
  INVALID_CONFIGURATION: "InvalidConfiguration",
} as const;
const HYDRATION_PAGE_SIZE = 200;
const DISCARD_CAUSES: readonly string[] = Object.values(DISCARD_CAUSE);
function isDiscardCause(status: StreamStatus): status is StreamStatus & DiscardCause {
  return DISCARD_CAUSES.includes(status);
}
/** A discard cause is the status the foreground Stream ended with; anything else reads as failed. */
function discardCause(status: StreamStatus): DiscardCause {
  return isDiscardCause(status) ? status : DISCARD_CAUSE.FAILED;
}
export interface SessionOptions {
  id?: string;
  scope?: Scope;
  model?: ModelSelection;
  metadata?: JsonObject;
  threadId?: string;
}
export type SessionThreadOptions = Pick<
  CreateThreadOptions,
  "id" | "title" | "messages" | "metadata"
>;
export interface SessionModelInfo {
  readonly id: string;
  readonly name: string;
  readonly profile: Readonly<ModelProfile>;
}
export interface ThreadTarget {
  threadId?: string;
}
/** The Agent's call options without those a Session owns: its stream ids and scope. `M` is the call's model selection. */
export type SessionCallOptions<A = Agent, M = ModelSelection> = Omit<AgentCallOptions<M, ContextInput<A>>, "id" | "scope">;
/** Options of a Session resume or recover: `context` stays optional because the stored one is kept unless given. */
export type SessionContinuationOptions<A = Agent, M = ModelSelection> = Omit<ContinuationCallOptions<M, ContextInput<A>>, "scope">;
/** What `session.resume` takes: an interrupt of the selected Thread and its answer, correlated like ResumeTarget. */
export type SessionResumeTarget<A = Agent> = InterruptAnswer<A, {}>;
type Observer = (event: StreamEvent) => unknown;
interface QueuedInput {
  receipt: ExecutionReceipt;
  thread: Thread;
  model: ModelRef;
  adapter?: ModelAdapter;
  modelOptions?: JsonObject;
  context?: JsonObject;
  limits?: Partial<StreamLimits>;
  disabledTools?: readonly string[];
  outputSchema?: z.ZodType;
  signal?: AbortSignal;
  messages: readonly MessageData[];
  release: () => void;
  /** Stops listening to the signal once the entry leaves the queue. */
  detach: () => void;
}
/** One session.abort(): the Session may select another Thread, or take input, before it is done. */
interface SessionAbort {
  reason: string;
  thread: Thread;
  /** The inputs it drops: those queued before the execution ended or, if earlier, before the abort resolved. */
  queued: readonly QueuedInput[];
  /** Resolved before the end, because a hook runs. */
  accepted?: boolean;
  /** The execution it ends: the Session's own, or the one found first. A later one is not its to end. */
  streamId?: string | null;
}
interface Foreground {
  thread: Thread;
  stream?: Stream;
  /** Settles once admit() has returned, with or without a stream. */
  admitting: Promise<void>;
  status: StreamStatus;
  done: Promise<void>;
  close: () => void;
  admitted: boolean;
  closed: boolean;
  /** A resume or recover, not new input. */
  continues: boolean;
  /** Set by session.abort(), which drops the queue; a call's own signal cancels only its execution. */
  abort?: SessionAbort;
  /** Set once its failed admission was reported as stream.error: a later abort cannot also report it as cancelled. */
  failureReported?: boolean;
  /** The inputs queued before another Session began to end this waiting answer: only they wait behind it. */
  behind?: readonly QueuedInput[];
}

/** A method type, so a Session of one Agent stays usable where any Session is expected. */
type FollowUp<A extends Agent<any, any, any, any>> = {
  method<M extends ModelSelection = ModelSelection>(
    input: StartInput,
    ...args: CallArguments<SessionCallOptions<A, M>>
  ): Promise<ExecutionReceipt>;
}["method"] & Readonly<{ count(): number; isEmpty(): boolean }>;
/** Carries its Controller's Agent types: call options, state and events. */
export class Session<A extends Agent<any, any, any> = Agent> {
  private readonly view = new StateView();
  readonly state = Object.freeze({ get: (): AgentState<A> => this.view.get() as AgentState<A> });
  isIdle(): boolean {
    return !this.busy && this.queued.length === 0 && !this.controlPending
      && !this.signalAdmission && this.pendingAdmissions === 0;
  }
  isDisposed(): boolean {
    return this.disposed;
  }
  /** @internal Hydrate once on selection/restoration; state.get() never reads storage. */
  async restoreState(): Promise<void> {
    const empty = new StateView().get();
    const { selection } = this;
    if (!selection) {
      this.view.update(empty);
      return;
    }
    const snapshot = await selection.readSnapshot();
    const records = { threadId: selection.id, atCheckpointId: snapshot.currentCheckpointId };
    // Without active work, a failed execution stays visible while recover can still retry it.
    const streamId = snapshot.activeStreamId
      ?? (await retryPosition(this.controller.backend, snapshot))?.execution?.streamId;
    const found = streamId
      ? await this.controller.backend.executions.get(RECORD_KIND.STREAMS, streamId, records)
      : null;
    const failed = !snapshot.activeStreamId && found?.status === STREAM_STATUS.FAILED;
    const stream = snapshot.activeStreamId || failed ? found : null;
    const interruptId = snapshot.execution?.pendingInterruptId;
    const tools: ToolExecutionRecord[] = [];
    if (stream) {
      let cursor: string | undefined;
      do {
        const page = await this.controller.backend.executions.page(RECORD_KIND.TOOLS, selection.id, {
          streamId: stream.id, atCheckpointId: snapshot.currentCheckpointId,
          limit: HYDRATION_PAGE_SIZE, cursor,
        });
        tools.push(...page.items);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
    }
    const interrupt = interruptId
      ? await this.controller.backend.executions.get(RECORD_KIND.INTERRUPTS, interruptId, records)
      : null;
    // The Session selected another Thread meanwhile, which hydrates by itself.
    if (this.selection !== selection) return;
    this.view.update({
      ...empty,
      threadId: selection.id,
      streamId: failed ? stream!.id : snapshot.activeStreamId,
      usage: stream?.directUsage ?? empty.usage,
      ...(failed ? { error: stream!.error, reason: stream!.reason } : {}),
      messages: snapshot.state.messages,
      status: stream?.status ?? "idle",
      interrupt,
      tools: stream ? stateTools(tools, stream.id, snapshot.state.messages) : [],
      queuedInputs: this.queued.length,
    });
    if (snapshot.activeStreamId) this.blocked.add(selection.id);
    else this.blocked.delete(selection.id);
  }
  private publishState(patch: Partial<RuntimeState> = {}): void {
    this.notify(stateChanged, {
      state: this.view.update({ ...patch, queuedInputs: this.queued.length }),
    });
  }
  readonly agent: A;
  private readonly sessionScope: Scope;
  readonly id: string;
  metadata(): JsonObject {
    return this.record.metadata;
  }
  scope(): Scope {
    return this.sessionScope;
  }
  private selection: Thread | null = null;
  private selectedModel: Model;
  private readonly observers = new Set<Observer>();
  private readonly queued: QueuedInput[] = [];
  private readonly inputCapacity = new InputCapacity();
  private readonly blocked = new Set<string>();
  private foreground?: Foreground;
  private disposed = false;
  private closing = false;
  private disposal?: Promise<void>;
  private sequence = 0;
  private controlPending = false;
  /** While a resume or recover is on its way: settles once it is admitted or failed. */
  private continuing?: Promise<void>;
  /** Per Thread, settles once the aborts this Session accepted have ended; the Thread's next input waits for that. */
  private readonly aborting = new Map<string, Promise<void>>();
  private signalAdmission?: Promise<void>;
  private pendingAdmissions = 0;
  /** @internal */ selectsSignalThread(threadId: string): boolean {
    return !this.disposed && !this.closing && this.selection?.id === threadId;
  }
  /** @internal */ async receiveSignal(
    threadId: string,
    message: MessageData,
    persist: boolean,
    deliver: () => Promise<boolean>,
  ): Promise<void> {
    this.check();
    const release = this.inputCapacity.reserve(message);
    this.pendingAdmissions++;
    let queued = false;
    try {
      await this.assertCurrent();
      if (!this.selectsSignalThread(threadId))
        fail(ERROR_CODE.THREAD_NOT_SELECTED, "Signal Thread is no longer selected");
      if (await deliver()) return;
      const admission = (this.signalAdmission ?? Promise.resolve()).then(
        async () => {
          if (await deliver()) return;
          await this.foreground?.done;
          await this.control(async () => {
            if (!this.selectsSignalThread(threadId))
              fail(ERROR_CODE.THREAD_NOT_SELECTED, "Signal Thread is no longer selected");
            const thread = await this.target(threadId);
            this.checkSelectionChange();
            await this.attach(
              thread,
              {
                input: [message],
                model: this.record.selectedModel.ref,
                modelOptions: this.record.selectedModel.options,
                initialSignal: { persist },
              },
              true,
            );
          });
        },
      );
      this.signalAdmission = admission;
      queued = true;
      void admission
        .catch((error) => this.controller.report(errorInfo(error)))
        .finally(() => {
          release();
          if (this.signalAdmission === admission)
            this.signalAdmission = undefined;
        });
    } finally {
      this.pendingAdmissions--;
      if (!queued) release();
    }
  }

  private async control<T>(action: () => Promise<T>, continues = false): Promise<T> {
    this.check();
    if (this.controlPending)
      fail(ERROR_CODE.SESSION_BUSY, "Session control operation is pending");
    this.controlPending = true;
    const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
    if (continues) this.continuing = settled;
    try {
      await this.assertCurrent();
      return await action();
    } finally {
      this.controlPending = false;
      this.continuing = undefined;
      settle();
    }
  }

  /** @internal */
  static create<A extends Agent<any, any, any>>(
    controller: Controller<A>,
    record: SessionRecord,
    model: Model,
    thread: Thread | null = null,
  ): Session<A> {
    return new Session(controller, record, model, thread);
  }
  private constructor(
    readonly controller: Controller<A>,
    private record: SessionRecord,
    model: Model,
    thread: Thread | null = null,
  ) {
    controller.requireReady();
    this.agent = controller.agent;
    this.sessionScope = record.scope;
    this.id = record.id;
    this.selection = thread;
    this.selectedModel = model;
  }
  /** @internal Prepare the initial selection before publishing the Session. */
  async prepareInitialThread(id: string): Promise<ThreadInfo> {
    const info = await prepareThread(this.controller, { id, scope: this.scope() }, undefined, this);
    this.selection = Thread.create(this.controller, info);
    await this.restoreState();
    return info;
  }
  /** @internal Called only after durable creation, never on restoration. */
  created(thread?: ThreadInfo): void {
    this.notify(sessionHooks.created, { model: this.selectedModel.ref });
    if (thread) this.publishThreadStarted(this.selection!, thread);
  }
  private publishThreadStarted(thread: Thread, info: ThreadInfo): void {
    this.notify(threadHooks.started, info, { threadId: thread.id, thread, scope: thread.scope() });
    this.publishState();
  }
  private async persist(
    patch: Partial<Pick<SessionRecord, "selectedThreadId" | "selectedModel">>,
  ): Promise<void> {
    const previous = this.record;
    const next = immutable({
      ...previous,
      ...patch,
      revision: previous.revision + 1,
      updatedAt: this.agent.clock.now(),
    });
    await this.controller.backend.sessions.compareAndSet(
      next,
      previous.revision,
    );
    this.record = next;
  }
  private async assertCurrent(): Promise<void> {
    const expected = this.record;
    const stored = await this.controller.backend.sessions.get(this.id, {
      scope: this.scope(),
    });
    this.check();
    if (
      !stored ||
      stored.revision !== expected.revision ||
      this.record !== expected
    )
      fail("CommitConflict", "Session changed; restore a current handle");
  }
  readonly model = Object.freeze({
    get: (): string => this.modelId(this.selectedModel.ref),
    name: (): string => this.selectedModel.ref.modelId,
    info: (): SessionModelInfo & { readonly options?: JsonObject } => {
      this.check();
      return immutable({
        id: this.model.get(),
        name: this.model.name(),
        profile: this.selectedModel.profile(),
        ...(this.record.selectedModel.options !== undefined
          ? { options: this.record.selectedModel.options }
          : {}),
      });
    },
    list: (): readonly SessionModelInfo[] => {
      this.check();
      const selected = this.model.get();
      const others = (this.selectedModel.models?.() ?? []).filter(
        (profile) => this.modelId(profile) !== selected,
      );
      return immutable([
        { id: selected, name: this.model.name(), profile: this.selectedModel.profile() },
        ...others.map((profile) => ({ id: this.modelId(profile), name: profile.modelId, profile })),
      ]);
    },
    /** A string is read against the selected model like every `model` option; `modelOptions` apply over its defaults. */
    switch: <S extends ModelSelection>(model: S, modelOptions?: ModelOptionsFor<S>): Promise<void> =>
      this.control(() => this.changeModel(model, modelOptions as JsonObject | undefined)),
    setEffort: (level: string): Promise<void> =>
      this.control(async () => {
        requireId(level, "effort level");
        const selected = this.controller.sessionModel(this.selectedModel.ref);
        if (!selected.adapter.effortOptions)
          fail(
            "UnsupportedOption",
            "This provider does not support effort selection",
          );
        const options = selected.adapter.effortOptions(
          level,
          this.record.selectedModel.options ?? {},
        );
        await this.changeModel(this.model.get(), options);
      }),
  });
  private modelId(ref: ModelRef): string {
    return ref.providerId + "/" + ref.modelId;
  }
  private check(): void {
    this.controller.requireReady();
    if (this.disposed || this.closing)
      fail("Disposed", "Session is closing or disposed");
  }
  private get busy(): boolean {
    return this.foreground?.status === "running";
  }
  private checkSelectionChange(): void {
    this.check();
    if (this.busy) fail(ERROR_CODE.SESSION_BUSY, "Session has active work");
  }
  private checkThreadSelectionChange(): void {
    this.checkSelectionChange();
    if (this.queued.length) fail(ERROR_CODE.SESSION_BUSY, "Session has queued input");
  }
  private selected(id?: string): string {
    const value = id ?? this.selection?.id;
    if (!value) fail(ERROR_CODE.THREAD_NOT_SELECTED, "Select or create a Thread first");
    return value;
  }
  private async target(id?: string): Promise<AgentThread<A>> {
    const thread = await getThread(this.controller, this.selected(id), {
      scope: this.scope(),
    });
    if (!thread) fail("ThreadNotFound", "Thread does not match Session scope");
    return thread;
  }
  /** A per-call model; it does not change the selected model. */
  private callModel(model: ModelSelection) {
    return useModelSelection(model, this.selectedModel.ref, (resolved) => this.controller.sessionModel(resolved));
  }
  private async changeModel(
    model: ModelSelection,
    options?: JsonObject,
  ): Promise<void> {
    validateModelOptions(options);
    const previous = this.selectedModel.ref;
    const selected = useModelSelection(model, previous, (resolved) => this.controller.sessionAdapter(resolved));
    const effective =
      options === undefined
        ? selected.stored.options
        : snapshotModelOptions({ ...selected.stored.options, ...options });
    const payload = immutable({
      previous,
      model: selected.stored.ref,
      ...(this.record.selectedModel.options !== undefined
        ? { previousOptions: this.record.selectedModel.options }
        : {}),
      ...(effective !== undefined ? { options: effective } : {}),
    });
    const modelChanged =
      canonicalJson(previous) !== canonicalJson(selected.stored.ref);
    const optionsChanged =
      canonicalJson(this.record.selectedModel.options ?? null) !==
      canonicalJson(effective ?? null);
    if (!modelChanged && !optionsChanged) return;
    await this.controller.hooks.authorize(
      sessionHooks.model.beforeChange,
      payload,
      this.context(),
    );
    this.check();
    const next = this.controller.sessionModel(selected.adapter).model;
    await this.persist({
      selectedModel: {
        ...selected.stored,
        ...(effective !== undefined ? { options: effective } : {}),
      },
    });
    this.selectedModel = next;
    this.notify(sessionHooks.model.changed, payload);
  }
  subscribe(observer: (event: AgentEvent<A>) => unknown): () => void;
  subscribe<N extends AnyEvent>(
    name: N,
    observer: (event: AgentEvent<A, N>) => unknown,
  ): () => void;
  subscribe(
    nameOrObserver: AnyEvent | ((event: any) => unknown),
    observer?: (event: any) => unknown,
  ): () => void {
    this.check();
    const handler: Observer =
      typeof nameOrObserver === "function"
        ? nameOrObserver
        : (event) => {
          if (event.type === nameOrObserver) return observer!(event);
        };
    this.observers.add(handler);
    return () => {
      this.observers.delete(handler);
    };
  }
  private emit(event: EventEnvelope): void {
    if (event.type === stateChanged) {
      const snapshot = event.payload.state as RuntimeState;
      // An abort still ends the Thread that was selected before.
      if (event.threadId !== this.selection?.id) return;
      if (snapshot !== this.view.get())
        this.view.update({ ...snapshot, queuedInputs: this.queued.length });
      event = new EventEnvelope(
        stateChanged,
        { state: this.view.get() },
        event,
      );
    }
    for (const observer of [...this.observers])
      notifyObserver(observer, event as StreamEvent, this.controller.report);
  }
  private context() {
    return {
      session: this,
      sessionId: this.id,
      controllerId: this.controller.id,
      agentId: this.agent.id,
      scope: this.scope(),
      threadId: this.selection?.id,
      sequence: ++this.sequence,
      timestamp: new Date().toISOString(),
    };
  }
  private notify<N extends AnyEvent>(
    name: N,
    payload: PayloadOf<N>,
    identity: Partial<EventContext> & { thread?: Thread } = {},
  ): Promise<void> {
    const context = { ...this.context(), ...identity };
    this.emit(new EventEnvelope(name, payload, context));
    return this.controller.hooks
      .dispatch(name, payload, context)
      .then(() => { })
      .catch((error) => this.controller.report(errorInfo(error)));
  }
  readonly thread = {
    create: (options: SessionThreadOptions = {}): Promise<AgentThread<A>> =>
      this.control(async () => {
        this.checkThreadSelectionChange();
        if (
          Object.keys(options).some(
            (key) => !["id", "title", "messages", "metadata"].includes(key),
          )
        )
          fail(
            "InvalidConfiguration",
            "Thread creation accepts id, title, messages and metadata only",
          );
        const thread = await createThread(
          this.controller,
          {
            ...options,
            scope: this.scope(),
          },
          this,
        );
        this.checkThreadSelectionChange();
        await this.persist({ selectedThreadId: thread.id });
        this.selection = thread;
        await this.restoreState();
        this.publishThreadStarted(thread, await this.controller.queries.requireThread(thread.id));
        return thread;
      }),
    switch: (id: string): Promise<AgentThread<A>> =>
      this.control(async () => {
        this.checkThreadSelectionChange();
        const thread = await this.target(id);
        this.checkThreadSelectionChange();
        const previousThreadId = this.selection?.id ?? null;
        await this.controller.hooks.authorize(
          sessionHooks.thread.beforeSwitch,
          immutable({ previousThreadId, threadId: id }),
          this.context(),
        );
        this.checkThreadSelectionChange();
        await this.persist({ selectedThreadId: thread.id });
        this.selection = thread;
        await this.restoreState();
        this.notify(sessionHooks.thread.switched, {
          previousThreadId,
          threadId: id,
        });
        this.publishState();
        return thread;
      }),
    get: (id: string): Promise<AgentThread<A> | null> => {
      this.check();
      return getThread(this.controller, id, { scope: this.scope() });
    },
    getId: (): string | null => this.selection?.id ?? null,
    list: (options: PageOptions = {}) => {
      this.check();
      return listThreads(this.controller, { ...options, scope: this.scope() });
    },
    rename: (title: string, target: ThreadTarget = {}): Promise<void> =>
      this.control(async () => {
        this.check();
        const id = this.selected(target.threadId);
        await renameThread(
          this.controller,
          id,
          title,
          { scope: this.scope() },
          this,
        );
        const thread = await this.target(id);
        this.notify(
          threadHooks.renamed,
          { threadId: id, title },
          { threadId: id, thread, scope: thread.scope() },
        );
      }),
    fork: (options: ForkOptions & ThreadTarget = {}): Promise<AgentThread<A>> =>
      this.control(async () => {
        this.check();
        const sourceThreadId = this.selected(options.threadId),
          thread = await forkThread(
            this.controller,
            sourceThreadId,
            {
              ...options,
              scope: this.scope(),
            },
            this,
          );
        this.publishThreadStarted(thread, await this.controller.queries.requireThread(thread.id));
        const source = await this.target(sourceThreadId);
        this.notify(
          threadHooks.forked,
          { threadId: sourceThreadId, forkedThreadId: thread.id },
          { threadId: sourceThreadId, thread: source, scope: source.scope() },
        );
        return thread;
      }),
    delete: (target: ThreadTarget = {}): Promise<void> =>
      this.removeThread(target, false),
    purge: (target: ThreadTarget = {}): Promise<void> =>
      this.removeThread(target, true),
    getHistory: async (options: HistoryOptions & ThreadTarget = {}) => {
      this.check();
      return (await this.target(options.threadId)).getHistory(options);
    },
  };
  private removeThread(
    target: ThreadTarget,
    permanent: boolean,
  ): Promise<void> {
    return this.control(async () => {
      this.check();
      const id = this.selected(target.threadId);
      const info = await this.controller.backend.threads.get(id, {
        includeDeleted: true,
      });
      const thread = info ? Thread.create(this.controller, info) : undefined;
      await (permanent ? purgeThread : deleteThread)(
        this.controller,
        id,
        { scope: this.scope() },
        this,
      );
      const stored = await this.controller.backend.sessions.get(this.id, {
        scope: this.scope(),
      });
      const expected = {
        ...this.record,
        selectedThreadId:
          this.record.selectedThreadId === id
            ? null
            : this.record.selectedThreadId,
        revision:
          this.record.revision + (this.record.selectedThreadId === id ? 1 : 0),
        updatedAt: stored?.updatedAt,
      };
      if (!stored || canonicalJson(stored) !== canonicalJson(expected))
        fail(
          "CommitConflict",
          "Session changed during thread deletion; restore a current handle",
        );
      this.record = stored;
      if (this.selection?.id === id) this.selection = null;
      if (!this.selection) {
        await this.restoreState();
        this.publishState();
      }
      this.notify(
        threadHooks.deleted,
        { threadId: id, permanent },
        { threadId: id, thread, scope: thread?.scope() ?? this.scope() },
      );
    });
  }
  private async enqueue<M extends ModelSelection = ModelSelection>(
    input: StartInput,
    ...args: CallArguments<SessionCallOptions<A, M>>
  ): Promise<ExecutionReceipt> {
    const [options = {}] = args as [SessionCallOptions?];
    this.check();
    requireCallOptions(options);
    if (this.controlPending)
      fail(ERROR_CODE.SESSION_BUSY, "Session control operation is pending");
    if (!this.selection)
      fail(ERROR_CODE.THREAD_NOT_SELECTED, "Select or create a Thread first");
    const { signal, context, outputSchema, disabledTools } = options;
    const limits = validateLimits(options.limits ?? {});
    requireSchema(outputSchema, "outputSchema");
    // Rejected now so nothing is queued; the engine parses the original value again at admission.
    admitContext(this.agent, context);
    const called = options.model === undefined ? undefined : this.callModel(options.model);
    const modelOptions = mergeModelOptions(
      called ? called.stored.options : this.record.selectedModel.options,
      options.modelOptions,
    );
    this.inputCapacity.check(input);
    const messages = inputMessages(typeof input === "string" ? new HumanMessage(input) : input);
    const release = this.inputCapacity.reserve(messages);
    this.pendingAdmissions++;
    let queued = false;
    try {
      await this.assertCurrent();
      if (disabledTools !== undefined) await this.agent.admitDisabledTools(disabledTools);
      // Rejected now so nothing is queued, like context; admission renders and checks it again.
      if (outputSchema) {
        const registry = this.agent.registry.capture();
        try {
          await this.agent.admitOutput({
            kind: "input",
            threadId: this.selection.id,
            input: messages,
            model: called ? called.stored.ref : this.record.selectedModel.ref,
            adapter: called?.adapter,
            modelOptions,
            outputSchema,
          }, registry);
        } finally {
          await registry.release();
        }
      }
      if (this.controlPending)
        fail(ERROR_CODE.SESSION_BUSY, "Session control operation is pending");
      const selected = this.selection;
      if (this.blocked.has(selected.id)) {
        await this.checkBlocked(selected.id);
        this.check();
        if (this.controlPending || this.selection !== selected)
          fail(ERROR_CODE.SESSION_BUSY, "Session selection changed while checking Thread activity");
      }
      if (signal?.aborted) fail(ERROR_CODE.CANCELLED, "Follow-up cancelled before it was queued");
      const receipt = immutable({
        streamId: this.agent.ids.next("stream"),
        threadId: this.selection.id,
      });
      const entry: QueuedInput = {
        receipt,
        thread: this.selection,
        model: called ? called.stored.ref : immutable(this.record.selectedModel.ref),
        adapter: called?.adapter,
        modelOptions,
        context,
        limits,
        disabledTools,
        outputSchema,
        signal,
        messages,
        release,
        detach: () => signal?.removeEventListener("abort", cancelQueued),
      };
      // Aborted while waiting, the input never starts; once started, the signal cancels its execution.
      const cancelQueued = () => this.discard(DISCARD_CAUSE.CANCELLED, [entry]);
      signal?.addEventListener("abort", cancelQueued, { once: true });
      this.queued.push(entry);
      queued = true;
      this.notify(sessionHooks.input.queued, { receipt });
      this.publishState();
      queueMicrotask(() => this.pump());
      return receipt;
    } finally {
      this.pendingAdmissions--;
      if (!queued) release();
    }
  }
  /** Queues the next input; `count()` and `isEmpty()` read what still waits. */
  readonly followUp: FollowUp<A> = Object.freeze(Object.assign(
    <M extends ModelSelection>(input: StartInput, ...args: CallArguments<SessionCallOptions<A, M>>) =>
      this.enqueue<M>(input, ...args),
    {
      count: (): number => this.queued.length,
      isEmpty: (): boolean => this.queued.length === 0,
    },
  ));
  /** Drop every queued input, or those of `only` that are still queued. */
  private discard(cause: DiscardCause, only?: readonly QueuedInput[]): void {
    const dropped = only ? only.filter((entry) => this.queued.includes(entry)) : [...this.queued];
    if (only && !dropped.length) return;
    for (const entry of dropped) {
      this.queued.splice(this.queued.indexOf(entry), 1);
      entry.release();
      entry.detach();
      this.notify(sessionHooks.input.discarded, {
        receipt: entry.receipt,
        cause,
      });
    }
    this.publishState();
  }
  private pump(): void {
    if (
      this.disposed ||
      this.closing ||
      this.busy ||
      (this.foreground && !this.foreground.closed) ||
      !this.queued.length ||
      this.blocked.has(this.queued[0]!.thread.id)
    )
      return;
    // Its end wakes this Session.
    if (this.agent.held(this.queued[0]!.thread.id)) return;
    const entry = this.queued.shift()!;
    entry.release();
    entry.detach();
    void this.attach(
      entry.thread,
      {
        input: entry.messages,
        id: entry.receipt.streamId,
        model: entry.model,
        adapter: entry.adapter,
        modelOptions: entry.modelOptions,
        context: entry.context,
        limits: entry.limits,
        disabledTools: entry.disabledTools,
        outputSchema: entry.outputSchema,
        signal: entry.signal,
      },
      true,
      entry.receipt,
    ).catch(() => { });
  }
  private attach(
    thread: Thread,
    options: ThreadStreamOptions,
    input: boolean,
    receipt?: ExecutionReceipt,
  ): Promise<ExecutionReceipt> {
    const previous = this.foreground;
    const before = this.view.get();
    const { promise: done, resolve: close } = Promise.withResolvers<void>();
    const { promise: admitting, resolve: admitReturned } = Promise.withResolvers<void>();
    const foreground: Foreground = {
      thread,
      admitting,
      status: "running",
      done,
      close,
      admitted: false,
      closed: false,
      continues: !input,
    };
    this.foreground = foreground;
    this.publishState({
      status: "running", interrupt: null, error: null,
      // A new execution does not carry the previous one's outcome; a resumed one keeps its own.
      ...(input ? { streamId: receipt?.streamId ?? null, usage: aggregateUsage([]), reason: null } : {}),
    });
    let discardQueued = true;
    // The inputs queued when the foreground's end was observed; input sent after it, even from its listener, still runs.
    let queuedAtEnd: readonly QueuedInput[] | undefined;
    const queuedBefore = () => foreground.abort?.accepted ? foreground.abort.queued : queuedAtEnd;
    return new Promise((resolve, reject) => {
      const rejected = (error: ErrorInfo) => {
        reject(errorFromInfo(error));
      };
      const cancelledBeforeAdmission = () => !foreground.admitted && !foreground.failureReported &&
        !!(foreground.abort || (receipt && options.signal?.aborted));
      const closed = () => {
        foreground.closed = true;
        foreground.close();
        if (!foreground.admitted && !input) {
          this.foreground = previous;
          return;
        }
        // An input cancelled before admission never started: its own signal drops only that input, session.abort() the queue too.
        if (cancelledBeforeAdmission()) {
          if (this.foreground === foreground) this.foreground = previous;
          if (receipt) this.notify(sessionHooks.input.discarded, { receipt, cause: DISCARD_CAUSE.CANCELLED });
          if (foreground.abort) this.discard(DISCARD_CAUSE.CANCELLED, queuedBefore());
          const { status, interrupt, error, streamId, usage, reason } = before;
          this.publishState({ status, interrupt, error, streamId, usage, reason });
          queueMicrotask(() => this.pump());
          return;
        }
        if (this.foreground === foreground) {
          if (
            foreground.status === "suspended" ||
            foreground.status === "interrupted"
          )
            this.blocked.add(thread.id);
          else {
            this.foreground = undefined;
            // An abort that came too late to cancel the execution still drops the queue.
            if ((foreground.abort || foreground.status !== "completed") && discardQueued)
              this.discard(foreground.abort ? DISCARD_CAUSE.CANCELLED : discardCause(foreground.status), queuedBefore());
          }
        }
        queueMicrotask(() => this.pump());
      };
      try {
        foreground.stream = thread.admit(
          options,
          {
            kind: "observer",
            admitted: (receipt) => {
              foreground.admitted = true;
              this.blocked.delete(thread.id);
              resolve(receipt);
            },
            rejected,
            withdrawn: () => !!input && cancelledBeforeAdmission(),
            observe: (event) => {
              if (event.type === streamHooks.end || event.type === streamHooks.error) queuedAtEnd = [...this.queued];
              if (event.type === streamHooks.end) {
                foreground.status = event.payload.status;
                discardQueued = (!options.recover || event.payload.reason !== TOOL_OUTCOME_UNKNOWN) &&
                  !(event.payload.status === "cancelled" && options.signal?.aborted && !foreground.abort);
              }
              if (event.type === streamHooks.suspended)
                foreground.status = "suspended";
              if (event.type === streamHooks.error) {
                foreground.status = statusAfterError(event.payload.persistedStatus);
                if (!foreground.admitted) foreground.failureReported = true;
              }
              this.emit(event);
            },
            closed,
          },
          this,
        );
      } catch (error) {
        foreground.status = "failed";
        const info = errorInfo(error);
        this.publishState({ status: "failed", error: info });
        // Reported like a failed admission that admit() delivers itself, so observers, a waiting abort and hooks see it. An
        // input already cancelled is reported once, by closed(), as discarded: the abort wins before admission.
        if (!(input && cancelledBeforeAdmission())) {
          foreground.failureReported = true;
          void this.notify(streamHooks.error, {
            target: "execution", error: info, lastKnownCheckpointId: null, persistedStatus: null, startedAt: null, endedAt: null,
          }, { threadId: thread.id, streamId: receipt?.streamId ?? options.recover?.streamId, thread });
        }
        rejected(info);
        closed();
      }
      admitReturned();
    });
  }
  private continue(
    command:
      | { resume: NonNullable<ThreadStreamOptions["resume"]> }
      | { recover: NonNullable<ThreadStreamOptions["recover"]> },
    options: SessionCallOptions,
  ): Promise<ExecutionReceipt> {
    return this.control(async () => {
      const limits = validateLimits(options.limits ?? {});
      requireSchema(options.outputSchema, "outputSchema");
      if (options.context !== undefined) admitContext(this.agent, options.context);
      if (options.disabledTools !== undefined) await this.agent.admitDisabledTools(options.disabledTools);
      // Like an Agent continuation: given options are merged over the stored ones by the engine.
      const modelOptions = mergeModelOptions(undefined, options.modelOptions);
      this.checkSelectionChange();
      const thread = await this.target();
      this.checkSelectionChange();
      await this.foreground?.done;
      this.checkSelectionChange();
      const selected = options.model !== undefined
        ? this.callModel(options.model)
        : await thread.readSnapshot().then(({ execution }) =>
          execution?.model ? this.controller.sessionModel(execution.model) : undefined);
      return this.attach(thread, {
        ...command,
        model: options.model !== undefined ? selected?.stored.ref : undefined,
        adapter: selected?.adapter,
        modelOptions,
        context: options.context,
        limits,
        disabledTools: options.disabledTools,
        outputSchema: options.outputSchema,
        signal: options.signal,
      }, false).catch(async (error) => {
        // Another owner still runs it, so it did not fail: show what is stored again.
        if (errorInfo(error).code === ERROR_CODE.OWNER_ACTIVE) await this.restoreState().then(() => this.publishState(), () => { });
        throw error;
      });
    }, true);
  }
  async resume<M extends ModelSelection = ModelSelection>(
    options: SessionContinuationOptions<A, M> & SessionResumeTarget<A>,
  ): Promise<ExecutionReceipt> {
    requireCallOptions(options);
    if (!isTarget(options.interrupt)) fail(ERROR_CODE.INVALID_CONFIGURATION, "resume takes { interrupt: { id }, value }");
    return this.continue(
      { resume: { interruptId: options.interrupt.id, value: options.value } },
      options,
    );
  }
  async recover<M extends ModelSelection = ModelSelection>(
    options: SessionContinuationOptions<A, M> & { streamId: string },
  ): Promise<ExecutionReceipt> {
    requireCallOptions(options);
    return this.continue({ recover: { streamId: options.streamId } }, options);
  }
  /** Send a signal to the selected Thread, like `agent.sendSignal({ threadId })`. */
  async sendSignal(options: Omit<SendSignalOptions, "threadId" | "streamId" | "scope">): Promise<void> {
    this.check();
    return this.agent.sendSignal({ ...options, threadId: this.selected(), scope: this.scope() });
  }
  async abort(options: { reason?: string } = {}): Promise<void> {
    this.check();
    const reason = requireCancelReason(options.reason);
    this.selected();
    const thread = this.selection!;
    return this.track(this.end({ reason, thread, queued: [...this.queued] }), thread.id);
  }
  /** Another Session may have ended what this one's input waits for. An abort in progress decides that itself. */
  private async checkBlocked(threadId: string): Promise<void> {
    // Input sent from now on does not wait behind this Session's answer, which another Session is ending.
    const ending = () => {
      const held = !!this.agent.held(threadId, true);
      if (held && this.asked(threadId)) this.foreground!.behind ??= [...this.queued];
      return held;
    };
    const before = ending();
    const { activeStreamId } = await this.controller.queries.requireThread(threadId, { scope: this.scope() });
    // What ends holds the Thread until its last hooks have run, also after the end is stored; it wakes this Session then.
    if (!ending() && !before && !activeStreamId && !this.aborting.has(threadId)) this.blocked.delete(threadId);
  }
  /** Whether this Session's own answer waits on the Thread. */
  private asked(threadId: string): boolean {
    return !!this.foreground?.closed && this.foreground.thread.id === threadId;
  }
  /** @internal A run or cancel on this Thread ended, so input that waited for it may start. */
  wake(threadId: string, status?: StreamStatus): void {
    if (!this.blocked.has(threadId)) return this.pump();
    if (this.closing || this.aborting.has(threadId)) return;
    if (this.asked(threadId)) {
      const { behind = [...this.queued] } = this.foreground!;
      this.foreground!.behind = undefined;
      if (status && TERMINAL_STREAM_STATUSES.includes(status)) {
        this.foreground = undefined;
        // As when this Session ends its answer itself.
        if (status !== STREAM_STATUS.COMPLETED) this.discard(discardCause(status), behind);
      }
    }
    if (!(this.queued.length || this.pendingAdmissions)) return;
    void this.checkBlocked(threadId).catch((error) => {
      // The input then runs or fails visibly: nothing else would wake it.
      this.blocked.delete(threadId);
      this.controller.report(errorInfo(error));
    }).then(() => this.pump());
  }
  /** close() waits for an accepted abort, also for what follows one that a hook asked for. */
  private track(abort: Promise<void>, threadId: string): Promise<void> {
    const ended = Promise.allSettled([this.aborting.get(threadId), abort]).then(() => {
      if (this.aborting.get(threadId) !== ended) return;
      this.aborting.delete(threadId);
      // Input sent during an abort that failed relied on it, and a wake during the abort was left to it.
      if (this.blocked.has(threadId)) this.wake(threadId);
    });
    this.aborting.set(threadId, ended);
    return abort;
  }
  /** Goes on with an abort that resolves now: input sent after it is not its to drop. */
  private later(abort: SessionAbort, rest: Promise<void>): void {
    abort.accepted = true;
    abort.queued = [...this.queued];
    void this.track(rest, abort.thread.id).catch((error) => this.controller.report(errorInfo(error)));
  }
  private async end(abort: SessionAbort): Promise<void> {
    // The Session may run input for another Thread by now.
    const foreground = this.foreground?.thread.id === abort.thread.id ? this.foreground : undefined;
    if (foreground?.status === "running") {
      foreground.abort = abort;
      // Before admit() returns, as from an observer of the running state or a stream.error hook of a synchronously failed admission, wait for its stream.
      if (!foreground.stream) await foreground.admitting;
      abort.streamId = foreground.stream?.id;
      const ended = !foreground.stream || await this.agent.abortSessionStream(foreground.stream, abort.reason);
      // A continuation that was not admitted leaves its execution waiting. Its stream.error hooks may await this abort, so do not wait for it to close.
      const rest = async () => foreground.status === "suspended" ? this.end(abort)
        : foreground.continues && !foreground.admitted ? this.cancelWaiting(abort) : undefined;
      if (ended) return rest();
      // The caller may be a hook that this execution waits for.
      return this.later(abort, foreground.done.then(rest));
    }
    if (this.continuing) {
      await this.continuing;
      return this.end(abort);
    }
    // Not even a microtask without one: the next queued input would start.
    if (foreground) await foreground.done;
    return this.cancelWaiting(abort);
  }
  private async cancelWaiting(abort: SessionAbort): Promise<void> {
    const { thread, reason } = abort, { id } = thread;
    // Nothing waits for an answer here, so the queue would run next.
    if (!this.blocked.has(id)) this.discard(DISCARD_CAUSE.CANCELLED, abort.queued);
    // A cancel in progress is of the execution this Session shows; a slow read may already find the next one.
    if (this.agent.canceling.has(id))
      abort.streamId ??= this.agent.running(id) ?? (this.selection === thread ? this.view.get().streamId : undefined);
    // Not through the Thread handle: an accepted abort also ends its execution while the Controller is shutting down.
    // An execution whose end is stored still holds the Thread until its last hooks have run.
    const find = async () => {
      const found = (await this.controller.queries.requireThread(id, { scope: this.scope() })).activeStreamId ?? this.agent.running(id);
      abort.streamId ??= found;
      return found === abort.streamId ? found : null;
    };
    let own = false;
    await this.agent.cancelOnce(id, find, async (activeStreamId) => {
      if (!activeStreamId) return;
      own = true;
      this.blocked.add(id);
      let seen = false;
      await this.agent.cancel(
        id,
        activeStreamId,
        reason,
        {
          kind: "observer",
          observe: (event) => {
            if (event.type === streamHooks.end) {
              seen = true;
              // Input sent after the end, even from its listener, still runs.
              if (!abort.accepted) abort.queued = [...this.queued];
            }
            this.emit(event);
          },
        },
        { session: this, thread },
      );
      await this.unblock(abort, !seen);
    });
    const canceling = this.agent.canceling.get(id);
    // The cancel reports its own failure once it was accepted.
    if (own) return canceling && this.later(abort, canceling.done.catch(() => { }));
    // Another caller ended it, without this Session's events.
    if (!canceling) return this.unblock(abort, true);
    // Its cancel waits for the hook that asks.
    this.discard(DISCARD_CAUSE.CANCELLED, abort.queued);
    this.blocked.add(id);
    const refresh = () => this.unblock(abort, true);
    this.later(abort, canceling.done.then(refresh, refresh));
  }
  /** Nothing waits on the abort's Thread any more: drops its inputs and starts the next one. */
  private async unblock(abort: SessionAbort, refresh: boolean): Promise<void> {
    const { thread } = abort, { id } = thread;
    if (!this.blocked.has(id)) return;
    if (this.asked(id)) this.foreground = undefined;
    this.discard(DISCARD_CAUSE.CANCELLED, abort.queued);
    // Before the queue starts: a run that began meanwhile would block the Thread again.
    if (refresh && this.selection === thread)
      await this.restoreState().then(() => this.publishState(), (error) => {
        // The end is stored all the same.
        this.blocked.delete(id);
        this.controller.report(errorInfo(error));
      });
    else this.blocked.delete(id);
    queueMicrotask(() => this.pump());
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    if (this.disposal) {
      this.agent.askAgain();
      return this.disposal;
    }
    if (this.controlPending)
      fail(ERROR_CODE.SESSION_BUSY, "Session control operation is pending");
    this.checkSelectionChange();
    return this.close();
  }
  /** @internal Controller closes handles while its runtime is shutting down. */
  close(force = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.disposal)
      return force
        ? this.disposal.catch(() => this.close(true))
        : this.disposal;
    this.closing = true;
    this.disposal = (async () => {
      try {
        await this.foreground?.done;
        for (const [threadId, abort] of this.aborting) await this.agent.outlast(threadId, abort);
        this.discard(DISCARD_CAUSE.CLOSED);
        this.disposed = true;
        this.publishState({ status: "closed" });
        this.controller.forgetSession(this);
        await this.notify(sessionHooks.closed, {});
        this.observers.clear();
      } catch (error) {
        this.closing = false;
        this.disposal = undefined;
        queueMicrotask(() => this.pump());
        throw error;
      }
    })();
    return this.disposal;
  }
}
