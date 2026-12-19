import { fail } from "./errors.js";
import { immutable, type JsonObject, type JsonValue } from "./helpers/json.js";
import { inputMessages } from "./messages/codec.js";
import type { Controller } from "./controller.js";
import type { Model } from "./models/profile.js";
import type { ModelAdapter, ModelRef } from "./models/contract.js";
import type { MessageData } from "./messages/message.js";
import type {
  PageOptions,
  Scope,
  StreamLimits,
  ThreadInfo,
  RecordKind,
} from "./state/schema.js";
import type { HistoryOptions } from "./state/queries.js";
import type { InterruptStatus } from "./state/schema.js";
import type { ModelAttemptStatus, StreamStatus, ToolExecutionStatus, TurnStatus } from "./trace/records.js";

import type { DeliveryTarget, Stream } from "./engine/delivery.js";
import { aggregateUsage } from "./trace/usage.js";
import type { SessionHookHandle } from "./plugins/context.js";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const THREAD_NOT_FOUND = "ThreadNotFound";
export interface ExecutionListOptions<S extends string = string> extends PageOptions {
  status?: S;
}
/** @internal */
export type ThreadStreamOptions = {
  adapter?: ModelAdapter;
  signal?: AbortSignal;
  context?: JsonObject;
  modelOptions?: JsonObject;
  limits?: Partial<StreamLimits>;
} & (
    | {
      input: MessageData | readonly MessageData[];
      id?: string;
      model: Model | ModelRef;
      initialSignal?: { persist: boolean };
      resume?: never;
      recover?: never;
    }
    | {
      input?: never;
      resume: { interruptId: string; value: JsonValue };
      recover?: never;
      model?: Model | ModelRef;
    }
    | {
      input?: never;
      resume?: never;
      recover: { streamId: string };
      model?: Model | ModelRef;
    }
  );
export class Thread {
  readonly id: string;
  private readonly threadScope: Scope;
  private disposed = false;
  /** @internal */
  static create(controller: Controller, info: ThreadInfo): Thread {
    return new Thread(controller, info);
  }
  private constructor(
    private readonly controller: Controller,
    info: ThreadInfo,
  ) {
    this.id = info.id;
    this.threadScope = immutable(info.scope);
  }
  scope(): Scope {
    return this.threadScope;
  }
  private check(): void {
    this.controller.requireReady();
    if (this.disposed) fail("Disposed", "Thread handle is disposed");
  }
  private get query() {
    this.check();
    return this.controller.queries;
  }
  private get filter() {
    return { scope: this.scope() };
  }
  /** @internal Read execution state without scanning model usage history. */
  async readSnapshot() {
    const head = await this.query.requireThread(this.id, this.filter),
      cp = await this.controller.backend.checkpoints.get(head.currentCheckpointId);
    this.check();
    if (!cp) fail(THREAD_NOT_FOUND, "Thread checkpoint is no longer available");
    return {
      ...cp,
      activeStreamId: head.activeStreamId,
      currentCheckpointId: cp.id,
    };
  }
  async snapshot() {
    const snapshot = await this.readSnapshot(),
      attempts = await this.controller.backend.executions.listRecords(
        "model_attempts",
        this.id,
      );
    return {
      ...snapshot,
      usage: aggregateUsage(attempts),
    };
  }
  getHistory(options: HistoryOptions = {}) {
    return this.query.getHistory(this.id, options, this.filter);
  }
  getCheckpoint(id: string) {
    return this.query.getCheckpoint(this.id, id, this.filter);
  }
  listCheckpoints(options: PageOptions = {}) {
    return this.query.listCheckpoints(this.id, options, this.filter);
  }
  getStream(id: string) {
    return this.query.getRecord("streams", this.id, id, this.filter);
  }
  listStreams(options: ExecutionListOptions<StreamStatus> = {}) {
    return this.listExecutions("streams", options);
  }
  listTurns(options: ExecutionListOptions<TurnStatus> = {}) {
    return this.listExecutions("turns", options);
  }
  listModelAttempts(options: ExecutionListOptions<ModelAttemptStatus> = {}) {
    return this.listExecutions("model_attempts", options);
  }
  listToolExecutions(options: ExecutionListOptions<ToolExecutionStatus> = {}) {
    return this.listExecutions("tool_executions", options);
  }
  private listExecutions<K extends RecordKind>(kind: K, options: ExecutionListOptions) {
    if (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).some((key) => !["status", "limit", "cursor"].includes(key)) ||
      (options.status !== undefined && typeof options.status !== "string") ||
      (options.cursor !== undefined && typeof options.cursor !== "string")) {
      fail(INVALID_CONFIGURATION, "Execution lists accept an optional object with status, limit and cursor");
    }
    return this.query.listRecords(kind, this.id, options, this.filter);
  }
  getInterrupt(id: string) {
    return this.query.getRecord("interrupts", this.id, id, this.filter);
  }
  listInterrupts(options: ExecutionListOptions<InterruptStatus> = {}) {
    return this.query.listRecords("interrupts", this.id, options, this.filter);
  }
  /** @internal */ stream(options: ThreadStreamOptions): Stream {
    return this.admit(options, { kind: "iterator" });
  }
  /** @internal */ admit(
    options: ThreadStreamOptions,
    target: DeliveryTarget,
    session?: SessionHookHandle,
  ): Stream {
    this.check();
    const controller = this.controller,
      selection = options.model
        ? controller.sessionModel(options.model)
        : undefined,
      model = selection?.stored.ref;
    const common = {
      threadId: this.id,
      signal: options.signal,
      thread: this,
      session,
      adapter: options.adapter ?? selection?.adapter,
      context: options.context,
      modelOptions: options.modelOptions,
      limits: options.limits,
    };
    const prepare = async () => {
      await controller.queries.requireThread(this.id, this.filter);
    };
    if (options.input !== undefined) {
      if (options.resume || options.recover)
        fail(INVALID_CONFIGURATION, "Choose one execution command");
      return controller.agent.admit(
        {
          ...common,
          kind: "input",
          id: options.id,
          input: inputMessages(options.input),
          model: model!,
          initialSignal: options.initialSignal,
        },
        target,
        prepare,
      );
    }
    if (options.resume) {
      if (options.recover)
        fail(INVALID_CONFIGURATION, "Choose one execution command");
      return controller.agent.admit(
        { ...common, kind: "resume", ...options.resume, model },
        target,
        prepare,
      );
    }
    if (options.recover)
      return controller.agent.admit(
        { ...common, kind: "recover", ...options.recover, model },
        target,
        prepare,
      );
    return fail(INVALID_CONFIGURATION, "Choose input, resume or recover");
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.check();
    this.disposed = true;
  }
}
