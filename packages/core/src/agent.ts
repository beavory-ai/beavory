import {
  stream as streamHooks,
  stateChanged,
  type StreamOutcome,
} from "./events/type.js";
import type { z } from "zod";
import type { Controller } from "./controller.js";
import { admitContext, checkDisabledTools, checkToolContexts, requireToolNames } from "./engine/execution-context.js";
import { checkOutputSupport, outputSpec } from "./engine/output.js";
import { requireSchema } from "./helpers/schema-data.js";
import type { Model } from "./models/profile.js";
import type {
  ModelAdapter,
  ModelOptionsFor,
  ModelRef,
  ModelSelection,
} from "./models/contract.js";
import { refOf, resolveModelSelection } from "./models/selection.js";
import type { ExecutionOutput, InterruptRecord, Scope, StreamLimits } from "./state/schema.js";
import { TERMINAL_STREAM_STATUSES, TOOL_OUTCOME_UNKNOWN, type StreamStatus, type ToolExecutionRecord } from "./trace/records.js";
import type { InterruptionDefinition, InterruptionMap } from "./engine/interrupt.js";
import { matchesScope, normalizeScope } from "./state/scope.js";
import type { StorageBackend } from "./state/storage-ports.js";
import type { PluginHost } from "./plugins/host.js";
import { trialAgent, trialOf, type TrialAgent } from "./engine/trial.js";
import { TRIAL } from "./engine/trial-symbol.js";
import type { RegistryLease } from "./plugins/registry.js";
import {
  createDelivery,
  type Attachment,
  type Stream,
  type DeliveryTarget,
} from "./engine/delivery.js";
export type { Stream, DeliveryTarget } from "./engine/delivery.js";
import { DEFAULT_CANCEL_REASON, cancelReasonOf, requireCancelReason } from "./engine/abort.js";
import {
  errorFromInfo,
  errorInfo,
  fail,
  requireId,
  BeavoryError,
} from "./errors.js";
import {
  immutable,
  randomIds,
  systemClock,
  type Clock,
  type IdGenerator,
  type JsonObject,
  type JsonValue,
} from "./helpers/json.js";
import {
  normalizeInstruction,
  type Instruction,
} from "./instructions/instruction.js";

import type { MessageData } from "./messages/message.js";
import type { AnyEvent, EventEnvelope, PayloadOf } from "./events/definition.js";
import type { PartialOutput, RuntimeState, StateTool } from "./runtime-state.js";
import { Tool, type SchemaOutput, type ToolMap } from "./tools/tool.js";
import { jsonSchema } from "./tools/json-schema.js";
import { execute, cancel } from "./engine/execution.js";
import type {
  ExecutionContext,
  ExecutionFrame,
  ExecutionRequest,
} from "./engine/frame.js";
export type { ExecutionFrame, ExecutionRequest } from "./engine/frame.js";
import { hook } from "./engine/hooks.js";
import {
  put,
  rows,
  commit,
  updateUsage,
  prepareMessage,
  appendMessage,
  finish,
} from "./engine/checkpoint.js";
import { services } from "./engine/services.js";
import { callAgent, chooseModel, continuationModel } from "./engine/call.js";
import type { ExecutionRuntime } from "./engine/runtime.js";
import { isModelAdapter } from "./models/stream.js";
import { reserveId } from "./helpers/identity.js";
import { createSignalMessage, type SendSignalOptions } from "./signal.js";
import { InputCapacity } from "./helpers/input-capacity.js";
import {
  reserveSignals,
  releaseSignals,
  failAdmission,
  findSignalTarget,
  retainedSignals,
  deliverSignal,
  clearSignals,
} from "./engine/signal-delivery.js";
import {
  resumeAgent,
  recoverAgent,
  cancelRetained,
  closeStandalone,
  abortStandalone,
  STREAM_NOT_FOUND_MESSAGE,
} from "./engine/continuation.js";

const ERROR_CODE = {
  INVALID_CONFIGURATION: "InvalidConfiguration",
  INVALID_TRANSITION: "InvalidTransition",
  DISPOSED: "Disposed",
  THREAD_NOT_FOUND: "ThreadNotFound",
  STREAM_NOT_FOUND: "StreamNotFound",
  ALREADY_TERMINAL: "AlreadyTerminal",
  CANCELLED: "Cancelled",
} as const;
/** Execution record kinds that Agent and Session read directly. */
export const RECORD_KIND = {
  STREAMS: "streams",
  TOOLS: "tool_executions",
  INTERRUPTS: "interrupts",
} as const;
const SUSPENDED_STATUS = "suspended";
const CANCELLED_STATUS = "cancelled";
const INTERRUPTED_STATUS = "interrupted";
const DEFAULT_TOOL_CONCURRENCY = 3;

export type StartInput = string | MessageData | readonly MessageData[];
/**
 * What `{ resume }` takes: the interrupt, which an outcome's record satisfies, and the answer its responseSchema's
 * input allows. Correlated by `kind` and `definitionId` on a typed Agent; any JSON answer on an untyped one.
 */
export type ResumeTarget<A = Agent> = InterruptAnswer<A, { threadId: string }>;
export interface RecoverTarget {
  threadId: string;
  streamId: string;
}
export type AgentInput<A = Agent> =
  | StartInput
  | { resume: ResumeTarget<A>; recover?: never }
  | { recover: RecoverTarget; resume?: never };
export interface AgentOptions<
  M extends ModelSelection = ModelSelection,
  T extends AgentTools = AgentTools,
  C extends z.ZodType | undefined = undefined,
  Id extends string = string,
> {
  /** Kept as a literal type, so a server and its client look the Agent up by it. */
  id: Id;
  model: M;
  instructions?: string | Instruction;
  limits?: Partial<StreamLimits>;
  tools?: T & NoInfer<ContextCheckedTools<T, C>>;
  toolConcurrency?: number;
  /** Validates every execution's `context` at admission; the parsed value is stored with the execution. */
  contextSchema?: C;
}
export type AgentTools = Readonly<Record<string, Tool>>;
/**
 * The tools of an Agent given none: `new Agent({ id, model })` infers its model, so it has no tools of its own and
 * still lists ToolMap's; the bare `Agent` type (model ModelSelection) stays untyped.
 */
export type DefaultTools<M> = [ModelSelection] extends [M] ? AgentTools : {};
/** A tool's contextSchema, `undefined` when it reads no context. */
type ToolContextSchema<X> = X extends Tool<any, any, any, any, infer S, any, any> ? S : undefined;
type ToolContextError<K> = { error: `tool ${K & string} needs context the Agent does not provide` };
/** Each tool whose contextSchema the Agent's context output cannot satisfy becomes a compile error naming its alias. */
export type ContextCheckedTools<T, C> = {
  [K in keyof T]: ToolContextSchema<T[K]> extends z.ZodType
  ? [C] extends [z.ZodType]
  ? [z.output<C>] extends [z.input<ToolContextSchema<T[K]>>] ? T[K] : ToolContextError<K>
  : ToolContextError<K>
  : T[K];
};
type ContextSchemaOf<A> = A extends Agent<any, any, infer C> ? C : undefined;
/** What callers pass as `context` for a contextSchema `C`: its input, any JSON object without one. */
export type ContextInputOf<C> = [C] extends [z.ZodType] ? z.input<C> : JsonObject;
/** What callers pass as `context`: the Agent's contextSchema input, any JSON object without one. */
export type ContextInput<A> = ContextInputOf<ContextSchemaOf<A>>;
/** What hooks and tools read as the execution context: the Agent's contextSchema output, any JSON object without one. */
export type ContextOutput<A> = [ContextSchemaOf<A>] extends [z.ZodType] ? z.output<ContextSchemaOf<A>> : JsonObject;
/** The names of the tools the Agent runs: its aliases and the tools plugins declare in ToolMap. */
export type ToolNameOf<A> = A extends Agent<any, infer T, any> ? (keyof T | keyof ToolMap) & string : string;
type ToolsOf<A> = A extends Agent<any, infer T, any> ? T : {};
/** Each tool a typed Agent runs as [alias, Tool]: its own and those plugins declare in ToolMap. */
type ToolEntry<A> =
  | { [K in keyof ToolsOf<A> & string]: [K, ToolsOf<A>[K]] }[keyof ToolsOf<A> & string]
  | { [K in keyof ToolMap & string]: [K, ToolMap[K]] }[keyof ToolMap & string];
/** An InterruptRecord of a known definition: `payload` and `response` typed from its schemas. */
export interface InterruptView<
  Kind extends InterruptRecord["kind"] = InterruptRecord["kind"],
  DefinitionId extends string = string,
  Payload = JsonValue,
  Response = JsonValue,
> extends Omit<InterruptRecord, "kind" | "definitionId" | "payload" | "response"> {
  kind: Kind;
  definitionId: DefinitionId;
  payload: Payload | null;
  response: Response | null;
}
/** One interruption a typed Agent can wait on: its record view and the answer its responseSchema takes. */
interface Waiting<View, Answer> {
  view: View;
  answer: Answer;
}
/** A resumable tool (one with a responseSchema) waits as a `tool-result` interrupt named by its alias. */
type ToolWaiting<E> = E extends [infer K extends string, Tool<any, infer R, any, any, any, any, infer Y>]
  // A bare Tool (R is any) declares no responseSchema the types can see.
  ? 0 extends 1 & R ? never : [R] extends [z.ZodType] ? Waiting<InterruptView<"tool-result", K, SchemaOutput<Y, never>, z.output<R>>, z.input<R>> : never
  : never;
type DecisionWaiting<K extends string, D> = D extends InterruptionDefinition<infer R, any, infer P>
  ? Waiting<InterruptView<"decision", K, SchemaOutput<P, never>, z.output<R>>, z.input<R>>
  : never;
type WaitingOf<A> =
  | ToolWaiting<ToolEntry<A>>
  | { [K in keyof InterruptionMap & string]: DecisionWaiting<K, InterruptionMap[K]> }[keyof InterruptionMap & string];
/**
 * The Agent's interrupts: one view per resumable tool and per InterruptionMap entry, narrowed by `definitionId`.
 * `never` (so `interrupt` is null) when there is none; the stored InterruptRecord on an untyped Agent.
 */
export type InterruptOf<A> = string extends ToolNameOf<A> ? InterruptRecord : WaitingOf<A>["view"];
/** Each interrupt of the Agent with the answer it takes; `Where` adds what locates the interrupt. */
export type InterruptAnswer<A, Where> = string extends ToolNameOf<A>
  ? { interrupt: Where & { id: string }; value: JsonValue }
  : WaitingOf<A> extends infer W
  ? W extends Waiting<infer V extends InterruptView, infer X>
  ? { interrupt: Where & { id: string; kind: V["kind"]; definitionId: V["definitionId"] }; value: X }
  : never
  : never;
/** A ToolExecutionRecord of a known tool: `output` typed from its outputSchema. */
export interface ToolExecutionView<Name extends string = string, Output = JsonValue>
  extends Omit<ToolExecutionRecord, "toolName" | "output"> {
  toolName: Name;
  output: Output | null;
}
type ToolExecutionViewOf<E> = E extends [infer K extends string, Tool<any, any, any, infer S, any, any, any>]
  ? ToolExecutionView<K, SchemaOutput<S, JsonValue>>
  : never;
/** The Agent's tool execution records, narrowed by `toolName`. */
export type ToolExecutionOf<A> = string extends ToolNameOf<A> ? ToolExecutionRecord : ToolExecutionViewOf<ToolEntry<A>>;
/** `Typed` for a schema whose output is known; any JSON for `z.ZodType`, `z.any()`, `z.unknown()` or a possible undefined. */
type KnownSchema<S, Typed> = [S] extends [z.ZodType] ? (unknown extends z.output<S> ? JsonValue : Typed) : JsonValue;
/**
 * The output of a call given `outputSchema: S`: its Zod output (a root that parses to undefined is stored as null);
 * `never` (so `output` is null) for a call without one; any JSON when the schema is not known at compile time.
 */
export type CallOutput<S> = [S] extends [undefined] ? never : KnownSchema<S, Exclude<z.output<S>, undefined>>;
/** The state's `output` while a call given `outputSchema: S` streams: PartialOutput of the schema's input side. */
type CallPartial<S> = [S] extends [undefined] ? never : KnownSchema<S, PartialOutput<Exclude<z.input<S>, undefined>>>;
/**
 * What one execution of the Agent produced: `generate`'s result and the `stream.end` payload. `Output` is the call's
 * structured output; any JSON by default, because the outcome of an Agent does not know which call made it.
 */
export type AgentOutcome<A, Output = JsonValue> = StreamOutcome<Output, InterruptOf<A>, AgentToolState<A>>;
type StateToolOf<E> = E extends [infer K, Tool<any, any, any, infer S, any, infer P, any>]
  ? StateTool<K, SchemaOutput<P, never>, SchemaOutput<S, JsonValue>>
  : never;
type AgentToolState<A> = string extends ToolNameOf<A> ? StateTool : StateToolOf<ToolEntry<A>>;
/**
 * The rendering state of the Agent's executions; `tools` narrowed by `toolName`. For a call, `output` is its `Partial`
 * value while the answer streams, then its validated `Output`.
 */
export type AgentState<A, Output = JsonValue, Partial = never> = RuntimeState<
  Partial | Output,
  AgentToolState<A>,
  InterruptOf<A>
>;
type ToolProgressOf<E> = E extends [infer K, Tool<any, any, any, any, any, infer P, any>]
  ? Omit<PayloadOf<"tool.progress">, "toolName" | "progress"> & { toolName: K; progress: SchemaOutput<P, never> }
  : never;
type ToolEndOf<E> = E extends [infer K, Tool<any, any, any, infer S, any, any, any>]
  ? Omit<PayloadOf<"tool.end">, "toolName" | "output"> & { toolName: K; output: SchemaOutput<S, JsonValue> | null }
  : never;
/** Event payloads narrowed for one Agent; every other event, and the tool events of an untyped Agent, keep their global payload. */
interface AgentPayloads<A, Output, Partial> {
  "tool.start": Omit<PayloadOf<"tool.start">, "toolName"> & { toolName: ToolEntry<A>[0] };
  "tool.progress": string extends ToolNameOf<A> ? PayloadOf<"tool.progress"> : ToolProgressOf<ToolEntry<A>>;
  "tool.end": string extends ToolNameOf<A> ? PayloadOf<"tool.end"> : ToolEndOf<ToolEntry<A>>;
  "stream.end": AgentOutcome<A, Output>;
  "stream.suspended": AgentOutcome<A, Output> & { checkpointId: string };
  "state.changed": { state: AgentState<A, Output, Partial> };
}
type AgentPayload<A, N extends AnyEvent, Output, Partial> =
  N extends keyof AgentPayloads<A, Output, Partial> ? AgentPayloads<A, Output, Partial>[N] : PayloadOf<N>;
/**
 * A stream event of the Agent (of event `N` when given), typed with its tools, outcome and state; `Output` and
 * `Partial` like AgentState.
 */
export type AgentEvent<A, N extends AnyEvent = AnyEvent, Output = JsonValue, Partial = never> = {
  [K in N]: EventEnvelope<AgentPayload<A, K, Output, Partial>, K>;
}[N];
/** The Agent's Stream: iterates AgentEvent. */
export type AgentStream<A, Output = JsonValue, Partial = never> = Stream<AgentEvent<A, AnyEvent, Output, Partial>>;
interface BaseCallOptions<M, S> {
  /** New executions only. */
  id?: string;
  model?: M;
  modelOptions?: ModelOptionsFor<M>;
  limits?: Partial<StreamLimits>;
  /**
   * Names of tools, a plugin's too, that this execution does not offer to the model and refuses when it calls them. Kept
   * over a suspension and a crash; a continuation's list replaces it, and a call that was already allowed goes on.
   */
  disabledTools?: readonly string[];
  /** Assigned on new executions, a filter on continuations. */
  scope?: Scope;
  signal?: AbortSignal;
  /** Sent to the provider as JSON Schema output; the final assistant text is parsed with it when the execution completes. A continuation passes the schema its execution started with. */
  outputSchema?: S;
}
/** `context` is required when the Agent's contextSchema has a required key. */
export type ContextOption<Context> = {} extends Context ? { context?: Context } : { context: Context };
/** Options of a new execution; `M` is the call's model selection, which types `modelOptions`. */
export type AgentCallOptions<M = ModelSelection, Context = JsonObject, S = z.ZodType> =
  BaseCallOptions<M, S> & ContextOption<Context>;
/** Options of a continuation: no `id`, and `context` stays optional because the stored one is kept unless given. */
export type ContinuationCallOptions<M = ModelSelection, Context = JsonObject, S = z.ZodType> =
  Omit<BaseCallOptions<M, S>, "id"> & { context?: Context };
export type CallOptionsFor<I, M = ModelSelection, Context = JsonObject, S = z.ZodType> =
  I extends StartInput ? AgentCallOptions<M, Context, S> : ContinuationCallOptions<M, Context, S>;
/** The options argument: required when the options have a required key (an impossible input, `never`, leaves it optional). */
export type CallArguments<O> = [O] extends [never] ? [options?: O] : {} extends O ? [options?: O] : [options: O];
/** @internal A continuation target given by plain JS: an object, not null or an array. */
export function isTarget(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** @internal Plain JS may pass null or a non-object for call options. */
export function requireCallOptions(options: unknown): void {
  if (options === null || typeof options !== "object")
    fail(ERROR_CODE.INVALID_CONFIGURATION, "Call options must be an object");
}
const STREAM_LIMIT_KEYS = ["maxTurns", "maxModelAttempts", "maxToolCalls", "outputRetries"] as const;
// outputRetries 0 turns repair off; every other limit needs room for at least one unit of work.
const limitMinimum = (key: string) => (key === "outputRetries" ? 0 : 1);
const DEFAULT_OUTPUT_RETRIES = 1;
/**
 * @internal Returns a copy without `undefined` values, which leave a limit unset, or undefined when none is
 * left: a continuation treats given limits as an override and commits it.
 */
export function validateLimits(limits: Partial<StreamLimits>): Partial<StreamLimits> | undefined {
  const entries = Object.entries(limits).filter(([, value]) => value !== undefined);
  for (const [key, value] of entries)
    if (!(STREAM_LIMIT_KEYS as readonly string[]).includes(key) || !Number.isInteger(value) ||
      value < limitMinimum(key))
      fail(ERROR_CODE.INVALID_CONFIGURATION, "Limits must be integers named " + STREAM_LIMIT_KEYS.join(", ") +
        ", at least 1 (outputRetries at least 0)");
  return entries.length ? Object.fromEntries(entries) : undefined;
}
/** What `stream` returns for a call given `outputSchema: S`. */
type TypedStream<M extends ModelSelection, T extends AgentTools, C extends z.ZodType | undefined, S> =
  AgentStream<Agent<M, T, C>, CallOutput<S>, CallPartial<S>>;
export class Agent<
  M extends ModelSelection = ModelSelection,
  T extends AgentTools = DefaultTools<M>,
  C extends z.ZodType | undefined = undefined,
  const Id extends string = string,
> {
  readonly id: Id;
  private readonly tools: readonly Tool[];
  /** @internal */ readonly toolConcurrency: number;
  private readonly model: M;
  /** @internal The default model with a string read as a ModelRef. */ readonly defaultModel: ModelAdapter | Model | ModelRef;
  readonly contextSchema: z.ZodType | undefined;
  /** The input side of `contextSchema` as frozen JSON Schema, `null` without one. */
  readonly contextJsonSchema: JsonObject | null;
  /** @internal */ readonly [TRIAL]: TrialAgent = trialAgent(this, () => this.controller, (model) => chooseModel(this, model, this.controller));
  private controller?: Controller;
  /** @internal */ attachController(controller: Controller): void {
    if (this.controller)
      fail("AgentAlreadyBound", "Agent already belongs to a Controller");
    this.controller = controller;
  }
  private runtime(): Controller {
    if (!this.controller)
      fail("ControllerNotReady", "Initialize a Controller for this Agent");
    return this.controller;
  }
  /** @internal */ get backend(): StorageBackend {
    return this.runtime().backend;
  }
  /** @internal */ get registry(): PluginHost {
    return this.runtime().hooks;
  }
  /** @internal */ readonly ids: IdGenerator;
  /** @internal */ readonly clock: Clock;
  private readonly configuredLimits: StreamLimits;
  private readonly instructions: Instruction;
  private readonly jobs = new Map<Promise<void>, AbortController>();
  /** @internal Cancels of waiting executions in progress, per Thread. A cancel still looking for its stream has no `streamId` yet. */
  readonly canceling = new Map<string, { streamId?: string | null; done: Promise<void> }>();
  /** @internal */ readonly hooksRunning = new Map<string, number>();
  private readonly outcomes = new WeakMap<Stream, Promise<StreamOutcome>>();
  /** The cancel a suspended handle issued, so abort can wait for it. */
  private readonly cancellations = new WeakMap<Stream, Promise<void>>();
  /** Settled when an execution fails before admission, before its stream.error hooks, which a handler may abort it from. */
  private readonly admissionFailures = new WeakMap<Stream, Promise<void>>();
  private readonly active = new Map<string, ExecutionFrame>();
  private readonly reservedStreamIds = new Set<string>();
  /** Controller handles whose stream is waiting suspended; each can still cancel it. */
  private readonly suspendedHandles = new Map<string, Stream>();
  private readonly pendingModels = new Map<string, ModelAdapter>();
  /** Direct executions on their way, by their delivery; each settles once it is admitted or rejected. */
  private readonly admitting = new Map<Attachment, Promise<void>>();
  /** Resolved when a shutdown or dispose is asked for again, as by a hook that a cancel in progress waits for. */
  private askedAgain = Promise.withResolvers<void>();
  private readonly signalCapacity = new InputCapacity();
  private closed = false;
  private readonly releaseId: () => void;
  private readonly resumeAdmissions = new Map<
    string,
    Promise<ExecutionFrame>
  >();
  constructor(options: AgentOptions<M, T, C, Id>) {
    this.id = requireId(options.id, "agent id") as Id;
    if (!options.model) fail("MissingModel", "Agent requires a default model");
    const tools: AgentTools = options.tools ?? {};
    const { toolConcurrency } = options;
    if (
      toolConcurrency !== undefined &&
      (!Number.isInteger(toolConcurrency) || toolConcurrency < 1)
    )
      fail(
        ERROR_CODE.INVALID_CONFIGURATION,
        "Tool concurrency must be a positive integer",
      );
    requireSchema(options.contextSchema, "contextSchema");
    this.contextSchema = options.contextSchema;
    this.contextJsonSchema = options.contextSchema ? jsonSchema(options.contextSchema, "input") : null;
    const values = Object.values(tools);
    if (values.some((tool) => !(tool instanceof Tool)))
      fail(ERROR_CODE.INVALID_CONFIGURATION, "Agent tools must be Tool instances");
    this.tools = Object.freeze(
      Object.entries(tools).map(([name, tool]) => {
        requireId(name, "tool alias");
        return name === tool.name ? tool : new Tool({ ...tool, name });
      }),
    );
    this.toolConcurrency = toolConcurrency ?? DEFAULT_TOOL_CONCURRENCY;
    const model: ModelSelection = options.model;
    this.model = (typeof model === "string" || "ref" in model ? model : immutable(model)) as M;
    this.defaultModel = resolveModelSelection(this.model, null);
    const ref = refOf(this.defaultModel);
    requireId(ref.providerId, "provider id");
    requireId(ref.modelId, "model id");
    this.ids = randomIds;
    this.clock = systemClock;
    this.instructions = normalizeInstruction(options.instructions);
    this.configuredLimits = immutable({
      maxTurns: 32,
      maxModelAttempts: 64,
      maxToolCalls: 128,
      outputRetries: DEFAULT_OUTPUT_RETRIES,
      ...validateLimits(options.limits ?? {}),
    });
    this.releaseId = reserveId("Agent", this.id, this);
  }
  /** Tools configured on this Agent, before execution-time plugin selection. */
  listTools(): readonly Tool[] {
    return this.tools;
  }
  /** Default model; per-execution overrides do not change this selection. */
  getModel(): M {
    return this.model;
  }
  /** Base instructions, before execution-time hook transformations. */
  getInstructions(): Instruction {
    return this.instructions;
  }
  /** Configured loop limits, including defaults; execution overrides are separate. */
  getLimits(): StreamLimits {
    return this.configuredLimits;
  }
  stream<
    I extends AgentInput<Agent<M, T, C>>,
    Selected extends ModelSelection = M,
    S extends z.ZodType | undefined = undefined,
  >(
    input: I,
    ...args: CallArguments<CallOptionsFor<I, Selected, ContextInputOf<C>, S>>
  ): TypedStream<M, T, C, S> {
    const [options = {}] = args as [CallOptionsFor<AgentInput>?];
    requireCallOptions(options);
    const value = input as AgentInput;
    if (value === null || typeof value !== "object" || Array.isArray(value) || !("resume" in value || "recover" in value))
      return callAgent(this, value as StartInput, options, this.controller) as TypedStream<M, T, C, S>;
    const { resume, recover } = value as { resume?: ResumeTarget; recover?: RecoverTarget };
    if (resume !== undefined && recover !== undefined)
      fail(ERROR_CODE.INVALID_CONFIGURATION, "Choose resume or recover");
    if (resume === undefined && recover === undefined) fail(ERROR_CODE.INVALID_CONFIGURATION, "Choose resume or recover");
    if ((options as AgentCallOptions).id !== undefined)
      fail(ERROR_CODE.INVALID_CONFIGURATION, "id applies only to new executions");
    if (this.closed) fail(ERROR_CODE.DISPOSED, "Agent closed");
    if (recover !== undefined && (!isTarget(recover) || Object.keys(recover).some(key => key !== "threadId" && key !== "streamId")))
      fail(ERROR_CODE.INVALID_CONFIGURATION, "recover takes only { threadId, streamId }");
    if (resume !== undefined && (!isTarget(resume) || !isTarget(resume.interrupt)))
      fail(ERROR_CODE.INVALID_CONFIGURATION, "resume takes { interrupt: { id, threadId }, value }");
    const threadId = requireId(recover ? recover.threadId : resume?.interrupt?.threadId!, "thread id");
    if (recover) requireId(recover.streamId, "stream id");
    else {
      requireId(resume!.interrupt.id, "interrupt id");
      if (resume!.value === undefined) fail(ERROR_CODE.INVALID_CONFIGURATION, "A resume needs a value");
    }
    // Same rule as abort(): Session-owned work is continued through its Session.
    if (findSignalTarget(this, { threadId })?.sessionOwned)
      fail(ERROR_CODE.STREAM_NOT_FOUND, STREAM_NOT_FOUND_MESSAGE);
    // The resolved model replaces the requested one.
    const requested = options as Omit<ContinuationCallOptions, "model" | "modelOptions">;
    const continuation = { ...requested, ...continuationModel(this, options, this.controller) };
    if (recover) return recoverAgent(this, recover, continuation, this.controller) as TypedStream<M, T, C, S>;
    return resumeAgent(
      this,
      { ...continuation, threadId, interruptId: resume!.interrupt.id, value: resume!.value },
      trialOf(options.signal) ? undefined : this.controller,
    ) as TypedStream<M, T, C, S>;
  }
  async generate<
    I extends AgentInput<Agent<M, T, C>>,
    Selected extends ModelSelection = M,
    S extends z.ZodType | undefined = undefined,
  >(
    input: I,
    ...args: CallArguments<CallOptionsFor<I, Selected, ContextInputOf<C>, S>>
  ): Promise<AgentOutcome<Agent<M, T, C>, CallOutput<S>>> {
    const stream = this.stream<I, Selected, S>(input, ...args);
    for await (const _event of stream);
    // The engine stores records; the Agent's types say which ones its tools, interruptions and outputSchema produce.
    return this.outcomes.get(stream as Stream)! as Promise<AgentOutcome<Agent<M, T, C>, CallOutput<S>>>;
  }
  async abort(streamId: string, { reason: given, scope }: { reason?: string; scope?: Scope } = {}): Promise<void> {
    // An empty reason records the default, as a signal aborted with one does.
    const reason = requireCancelReason(given);
    const box = findSignalTarget(this, { streamId });
    // A retry of a failed execution whose stream is not bound yet.
    const retry = box ? undefined : [...this.admitting.keys()].find(({ stream }) => stream.id === streamId);
    if (retry) {
      const { threadId } = retry.stream, runtime = this.runtime();
      if (scope !== undefined) await runtime.queries.requireThread(threadId, { scope });
      retry.keepReason(reason);
      return this.unlessInHook({ threadId, runtime }, Promise.resolve(this.admitting.get(retry)).then(() => this.abort(streamId, { reason, scope })));
    }
    if (!box) return this.abortStored(streamId, reason, scope);
    if (box.sessionOwned || (scope !== undefined && box.scope !== undefined && !matchesScope(box.scope, scope)))
      fail(ERROR_CODE.STREAM_NOT_FOUND, STREAM_NOT_FOUND_MESSAGE);
    if (scope !== undefined && box.scope === undefined)
      await box.runtime.queries.requireThread(box.threadId, { scope });
    const pending = [...this.admitting].filter(([{ stream }]) => stream.threadId === box.threadId);
    const keepReason = () => pending.forEach(([sink]) => sink.keepReason(reason));
    if (!box.admitted) {
      keepReason();
      // Abort once admitted; an execution that ends before its admission leaves nothing to abort.
      return this.unlessInHook(box, box.ready.then(() => this.abort(streamId, { reason, scope }), () => undefined));
    }
    const frame = this.active.get(streamId);
    if (frame && frame.request.threadId === box.threadId) {
      // A Controller handle cancels the stream if it ends suspended while unwinding.
      return this.unlessInHook(box, this.endStream(frame.sink.stream, reason).then(() => {
        // Still waiting, as after a cancel that failed, or continued by a resume that was on its way: end that too.
        if (findSignalTarget(this, { streamId }) === box) return this.abort(streamId, { reason, scope });
      }));
    }
    // Not even a microtask when there is nothing to wait for: a shutdown that starts right after this call then waits for the cancel.
    if (box.detaching) await box.detaching;
    if (box.sessionOwned || findSignalTarget(this, { streamId }) !== box) fail(ERROR_CODE.STREAM_NOT_FOUND, STREAM_NOT_FOUND_MESSAGE);
    // Like a suspended handle's cancel: a pending continuation holds the Thread lease, so wait and abort what it left.
    const canceling = this.canceling.get(box.threadId);
    // A cancel that is still looking for its stream ends the one that is active now.
    if (pending.length && !(canceling && (canceling.streamId ?? streamId) === streamId)) {
      keepReason();
      // Not all of them: of two answers, a standalone Agent admits the second only after the first one's run.
      return this.unlessInHook(box, Promise.race(pending.map(([, settled]) => settled)).then(() => this.abort(streamId, { reason, scope })));
    }
    await (abortStandalone(this, box.threadId, reason) ?? this.cancelStream(box.threadId, streamId, reason));
  }
  /** A hook of this execution cannot wait for what it delays: its abort is accepted and ends the execution later. */
  private unlessInHook({ threadId, runtime }: { threadId: string; runtime: ExecutionRuntime }, work: Promise<void>): Promise<void> {
    if (!this.hooksRunning.has(threadId)) return work;
    void work.catch((error) => runtime.report(errorInfo(error)));
    return Promise.resolve();
  }
  private cancelStream(threadId: string, streamId: string, reason: string): Promise<void> {
    return this.cancelOnce(threadId, async () => streamId, () => this.cancel(threadId, streamId, reason));
  }
  /** @internal Everyone who cancels the same waiting execution shares one cancel, with the first one's reason. */
  async cancelOnce(
    threadId: string,
    find: () => Promise<string | null | undefined>,
    cancel: (streamId: string | null | undefined) => Promise<void>,
  ): Promise<void> {
    const canceling = this.canceling.get(threadId);
    if (canceling) {
      const streamId = await find(), same = () => !streamId || streamId === canceling.streamId;
      // A hook that cancel waits for does not wait for it.
      if (same() && this.hooksRunning.has(threadId)) return;
      await canceling.done.catch(() => { });
      // A cancel holds the Thread until its lease is released: another Session's execution may have begun by then.
      return same() ? canceling.done : this.cancelOnce(threadId, find, cancel);
    }
    const started: { streamId?: string | null; done: Promise<void> } = { done: Promise.resolve() };
    const { promise: accepted, resolve: accept } = Promise.withResolvers<void>();
    this.canceling.set(threadId, started);
    let ended: StreamStatus | undefined;
    started.done = (async () => {
      started.streamId = await find();
      // Another Session runs or resumes it, and one of its hooks may be what asks: that hook cannot wait for the end it delays.
      if (this.hooksRunning.has(threadId)) {
        void started.done.catch((error) => this.runtime().report(errorInfo(error)));
        accept();
      }
      await cancel(started.streamId);
      if (started.streamId) ended = CANCELLED_STATUS;
    })().finally(() => {
      this.canceling.delete(threadId);
      this.controller?.wake(threadId, ended);
    });
    return Promise.race([started.done, accepted]);
  }
  /** @internal The execution that runs on this Thread, until its lease is released. */
  running(threadId: string): string | undefined {
    return [...this.active.values()].find((frame) => frame.request.threadId === threadId)?.stream.id;
  }
  /** @internal A run or cancel whose end may be stored but that holds this Thread until its last hooks have run; settles once it is released. */
  held(threadId: string, refused = false): Promise<unknown> | undefined {
    const ended = [...this.active.values()].find((frame) => frame.request.threadId === threadId && frame.stream.endedAt);
    // Not without a hook, unless the lease was refused: a cancel whose release is only unanswered holds nothing.
    const canceling = refused || this.hooksRunning.has(threadId) ? this.canceling.get(threadId) : undefined;
    return canceling?.done ?? (ended && this.outcomes.get(ended.sink.stream));
  }
  /** @internal A run gave its Thread back. */
  released(request: ExecutionRequest, outcome: StreamOutcome | undefined): void {
    // Its own call's signal, and a recovery that cannot tell what a tool did, end it without dropping what waits behind it.
    const keeps = (outcome?.status === CANCELLED_STATUS && request.signal?.aborted) || (request.kind === "recover" && outcome?.reason === TOOL_OUTCOME_UNKNOWN);
    this.controller?.wake(request.threadId, keeps ? undefined : outcome?.status, request.session);
  }
  /** @internal Tells what waits in `outlast` that a hook may be waiting for it. */
  askAgain(): void {
    this.askedAgain.resolve();
    this.askedAgain = Promise.withResolvers<void>();
  }
  /** @internal Waits for a cancel on this Thread, but not while one of its hooks runs: that hook may wait for the caller. */
  async outlast(threadId: string, cancel: Promise<unknown>): Promise<void> {
    let ended = false;
    const end = cancel.then(() => { ended = true; }, () => { ended = true; });
    while (!ended && !this.hooksRunning.has(threadId)) await Promise.race([end, this.askedAgain.promise]);
  }
  /** Cancels an execution that only storage holds: one that ended interrupted, or that another process left. */
  private async abortStored(streamId: string, reason: string, scope: Scope | undefined): Promise<void> {
    const { controller } = this;
    const stream = await controller?.queries.backend.executions.get(RECORD_KIND.STREAMS, streamId);
    if (!controller || !stream || !await controller.queries.getThread(stream.threadId, { scope }))
      return fail(ERROR_CODE.STREAM_NOT_FOUND, STREAM_NOT_FOUND_MESSAGE);
    if (TERMINAL_STREAM_STATUSES.includes(stream.status)) fail(ERROR_CODE.ALREADY_TERMINAL, "Execution already ended");
    if (stream.directAgentId !== this.id) fail(ERROR_CODE.STREAM_NOT_FOUND, STREAM_NOT_FOUND_MESSAGE);
    controller.requireReady();
    const { threadId } = stream;
    // Continued while it was read.
    if (findSignalTarget(this, { streamId })) return this.abort(streamId, { reason, scope });
    const pending = [...this.admitting].filter(([sink]) => sink.stream.threadId === threadId).map(([, settled]) => settled);
    if (pending.length)
      return this.unlessInHook({ threadId, runtime: controller }, Promise.race(pending).then(() => this.abort(streamId, { reason, scope })));
    return this.cancelStream(threadId, streamId, reason);
  }
  async sendSignal(options: SendSignalOptions): Promise<void> {
    if (this.closed) fail(ERROR_CODE.DISPOSED, "Agent closed");
    this.signalCapacity.check(options);
    const message = createSignalMessage(options);
    const release = this.signalCapacity.reserve(message);
    try {
      const scope = options.scope === undefined ? undefined : normalizeScope(options.scope);
      const persist = options.persist ?? true;
      const box = findSignalTarget(this, options);
      if (options.threadId !== undefined) {
        if (!this.controller)
          fail(
            "ThreadNotSelected",
            "Thread signal targets require a live Session",
          );
        const controller = this.controller;
        if (scope !== undefined)
          await controller.queries.requireThread(options.threadId, { scope });
        const session = controller.signalSession(
          options.threadId,
          box?.frame?.request.session,
        );
        await session.receiveSignal(
          options.threadId,
          message,
          persist,
          async () => {
            let current = findSignalTarget(this, options);
            // A retained mailbox is stale once another process finished its stream.
            while (current?.admitted && !current.frame) {
              const head = await controller.queries.requireThread(
                options.threadId!,
                { scope: session.scope() },
              );
              if (head.activeStreamId === current.id) break;
              releaseSignals(this, current.id);
              current = findSignalTarget(this, options);
            }
            if (current && !current.accepting) return false;
            if (!current) {
              const head = await controller.queries.requireThread(
                options.threadId!,
                { scope: session.scope() },
              );
              if (!head.activeStreamId) return false;
              const cp = await controller.backend.checkpoints.get(
                head.currentCheckpointId,
              );
              if (!cp?.execution?.pendingInterruptId)
                fail(
                  "RecoveryRequired",
                  "Recover Thread before delivering signal",
                );
              current = retainedSignals(
                this,
                head.activeStreamId,
                head.id,
                controller,
                (await controller.backend.executions.get(RECORD_KIND.STREAMS, head.activeStreamId))?.directAgentId !== this.id,
              );
            }
            deliverSignal(
              this.executionContext(current.runtime),
              current,
              message,
              persist,
            );
            return true;
          },
        );
        return;
      }
      if (!box) fail(ERROR_CODE.STREAM_NOT_FOUND, "Signal target is not active");
      if (scope !== undefined) {
        if (box.scope === undefined) await box.runtime.queries.requireThread(box.threadId, { scope });
        else if (!matchesScope(box.scope, scope)) fail(ERROR_CODE.THREAD_NOT_FOUND, "Thread does not match query");
      }
      deliverSignal(this.executionContext(box.runtime), box, message, persist);
    } finally { release(); }
  }
  /** This Agent's own adapter for a request that selects its model without one. */
  private withOwnAdapter<R extends ExecutionRequest>(request: R): R {
    if (
      request.adapter ||
      !isModelAdapter(this.model) ||
      request.model?.providerId !== this.model.ref.providerId ||
      request.model.connectionId !== this.model.ref.connectionId
    )
      return request;
    return {
      ...request,
      adapter:
        request.model.modelId === this.model.ref.modelId
          ? this.model
          : this.model.withModel?.(request.model.modelId),
    };
  }
  /**
   * @internal The spec of `outputSchema`; a new execution also runs the adapter's validate() on its first request, so an
   * adapter that cannot honor it fails before a Thread changes. Session.followUp runs it before queuing.
   */
  async admitOutput(
    request: ExecutionRequest & { outputSchema: z.ZodType },
    registry: RegistryLease,
  ): Promise<ExecutionOutput> {
    const output = await outputSpec(request.outputSchema);
    if (request.kind === "input") checkOutputSupport(registry, this.withOwnAdapter(request), output, trialOf(request.signal)?.instructions ?? this.instructions);
    return output;
  }
  /** @internal Rejects a wrong `disabledTools` before a Session changes, by the rule admission applies again. */
  async admitDisabledTools(names: readonly string[]): Promise<void> {
    requireToolNames(names);
    const registry = this.registry.capture();
    try {
      checkDisabledTools(registry.list("tool"), names);
    } finally {
      await registry.release();
    }
  }
  /** @internal Shared admission for Thread, Session and testing. */
  admit(
    request: ExecutionRequest,
    target: DeliveryTarget = { kind: "iterator" },
    prepare?: () => Promise<void>,
    runtime?: ExecutionRuntime,
    cleanup?: (outcome?: StreamOutcome) => Promise<void>,
    admitted?: () => void,
  ): Stream {
    const environment = runtime ?? this.runtime();
    if (environment === this.controller) this.controller!.requireReady();
    if (this.closed) fail(ERROR_CODE.DISPOSED, "Agent closed");
    request = { ...request, limits: validateLimits(request.limits ?? {}) };
    requireToolNames(request.disabledTools);
    // Before any Thread lookup, lease or hook; a continuation without context keeps the stored one.
    if (request.kind === "input" || request.context !== undefined)
      request = { ...request, context: admitContext(this, request.context) };
    requireSchema(request.outputSchema, "outputSchema");
    const id =
      request.kind === "input"
        ? requireId(request.id ?? this.ids.next("stream"), "stream id")
        : request.kind === "recover"
          ? request.streamId
          : undefined;
    if (request.kind === "input") {
      if (this.reservedStreamIds.has(id!) || this.active.has(id!))
        fail("RegistrationConflict", "Stream ID already in use: " + id);
      request = { ...request, id };
    }
    request = this.withOwnAdapter(request);
    const sink = createDelivery(
      request.threadId,
      this.ids,
      target,
      request.signal,
      environment.report,
      undefined,
      id,
      (state, identify) => {
        if (!environment.hooks.handles(stateChanged)) return;
        const session = request.session, context = identify();
        void environment.hooks
          .dispatch(
            stateChanged,
            { state: session?.state.get() ?? state },
            { ...context, ...(session ? { session } : {}) },
          )
          .catch((error) => environment.report(errorInfo(error), context));
      },
      (event) => {
        const release = registry.retain();
        void environment.hooks
          .dispatch(streamHooks.error, event.payload, { ...event }, registry)
          .finally(release)
          .catch((error) => environment.report(errorInfo(error), event));
      },
    );
    const registry = environment.hooks.capture();
    // Standalone handles get the same behaviour from retainStandalone; Session streams have Session.abort.
    const handled = environment === this.controller && !request.session;
    let requested: string | undefined;
    if (handled) {
      const stream = sink.stream,
        abort = stream.abort.bind(stream);
      stream.abort = (given) => {
        const reason = cancelReasonOf(given);
        if (this.holds(stream)) void this.cancelHeld(stream, reason, environment);
        else {
          requested ??= reason;
          abort(reason);
        }
      };
    }
    if (request.kind === "input") this.reservedStreamIds.add(id!);
    reserveSignals(this, request, environment);
    let settle: (() => void) | undefined;
    let admittedExecution = false;
    if (!request.session) {
      // Until it is admitted or rejected, an abort or the suspended handle's cancel waits for it.
      const settled = Promise.withResolvers<void>();
      this.admitting.set(sink, settled.promise);
      settle = () => {
        settled.resolve();
        this.admitting.delete(sink);
      };
    }
    // A failed admission lets a waiting cancel or Session abort through before its stream.error hooks run.
    const admissionFailed = Promise.withResolvers<void>();
    this.admissionFailures.set(sink.stream, admissionFailed.promise);
    sink.admissionFailed = () => { settle?.(); admissionFailed.resolve(); };
    const notifyAdmitted = sink.admitted;
    sink.admitted = () => {
      admittedExecution = true;
      // An admitted continuation, a Session's too, takes over from the suspended handle.
      if (request.kind !== "input") this.suspendedHandles.delete(sink.stream.id!);
      settle?.();
      admitted?.();
      notifyAdmitted();
    };
    const outcome = (async () => {
      let entered = false;
      let result: StreamOutcome | undefined;
      let failure: unknown;
      try {
        // Checked before prepare, which may create the Thread for a new execution; execute() rules on Session inputs.
        if (!request.session && sink.controller.signal.aborted) fail(ERROR_CODE.CANCELLED, "Execution cancelled before admission");
        // Here, not in the sync admission above, because plugin tools are only reachable through the captured registry; continuations check in resume.ts, where the stored context is known.
        if (request.kind === "input") checkToolContexts(registry.list("tool"), request.context ?? null);
        checkDisabledTools(registry.list("tool"), request.disabledTools);
        // A continuation's spec is compared with the stored one in resume.ts.
        if (request.outputSchema)
          request = { ...request, output: await this.admitOutput({ ...request, outputSchema: request.outputSchema }, registry) };
        await prepare?.();
        if (this.closed) fail(ERROR_CODE.DISPOSED, "Agent closed");
        entered = true;
        failure = await execute(
          this.executionContext(environment),
          request,
          sink,
          registry,
        );
        if (!sink.outcome) {
          if (failure !== undefined) throw failure;
          fail("AdmissionFailed", "Execution was not admitted");
        }
        result = sink.outcome;
        if (handled) this.holdSuspended(sink.stream, result, requested, environment);
        return result;
      } catch (error) {
        // execute() already delivered its failure as `stream.error`.
        if (failure !== undefined && error === failure) throw error;
        if (!entered) sink.admissionFailed();
        environment.report(errorInfo(error));
        const context = {
          controllerId: environment.id,
          agentId: this.id,
          threadId: request.threadId,
          streamId: sink.stream.id,
          handleId: sink.stream.handleId,
          timestamp: this.clock.now(),
        };
        const payload = {
          target: "execution" as const,
          error: errorInfo(error),
          lastKnownCheckpointId: null,
          persistedStatus: null,
          startedAt: null,
          endedAt: null,
        };
        // A Session input cancelled before admission is reported once, by its Session, as discarded: the abort wins.
        const withdrawn = !entered && sink.withdrawn();
        if (!entered) {
          if (sink.stream.id) failAdmission(this, sink.stream.id);
          if (!withdrawn) await environment.hooks
            .dispatch(streamHooks.error, payload, context, registry)
            .catch((cause) => environment.report(errorInfo(cause), context));
          await registry.release();
        }
        if (!withdrawn) sink.emit(streamHooks.error, payload, context);
        sink.rejected(errorInfo(error));
        sink.close();
        throw error;
      } finally {
        settle?.();
        // A recovery that failed before its admission had bound its stream already.
        if (sink.stream.id && (request.kind === "input" || admittedExecution || findSignalTarget(this, { streamId: sink.stream.id })?.accepting === false))
          releaseSignals(this, sink.stream.id, result);
        if (
          (request.kind === "input" || admittedExecution) &&
          result?.status !== SUSPENDED_STATUS &&
          sink.stream.id
        )
          this.reservedStreamIds.delete(sink.stream.id);
        await cleanup?.(result);
      }
    })();
    this.outcomes.set(sink.stream, outcome);
    const job = outcome.then(
      () => { },
      () => { },
    );
    this.jobs.set(job, sink.controller);
    void job.then(() => this.jobs.delete(job));
    return sink.stream;
  }
  private executionContext(
    runtime: ExecutionRuntime = this.runtime(),
  ): ExecutionContext {
    const execution: ExecutionContext = {
      agent: this,
      runtime,
      active: this.active,
      pendingModels: this.pendingModels,
      resumeAdmissions: this.resumeAdmissions,
      hooksRunning: this.hooksRunning,
      ids: this.ids,
      clock: this.clock,
      toolConcurrency: this.toolConcurrency,
      hook: (frame, definition, payload, toolExecutionId) =>
        hook(execution, frame, definition, payload, toolExecutionId),
      put,
      rows,
      commit: (frame, cause, change) => commit(execution, frame, cause, change),
      updateUsage: (frame) => updateUsage(execution, frame),
      prepareMessage: (frame, message) =>
        prepareMessage(execution, frame, message),
      appendMessage: (frame, message, change) =>
        appendMessage(execution, frame, message, change),
      services: (frame, toolExecutionId, toolName) =>
        services(execution, frame, toolExecutionId, toolName),
      finish: (frame, status, reason, error) =>
        finish(execution, frame, status, reason, error),
      report: (error) => runtime.report(errorInfo(error)),
    };
    return execution;
  }
  private holdSuspended(
    stream: Stream,
    outcome: StreamOutcome,
    requested: string | undefined,
    runtime: ExecutionRuntime,
  ): void {
    this.suspendedHandles.delete(outcome.streamId);
    if (outcome.status !== SUSPENDED_STATUS || this.active.has(outcome.streamId)) return;
    // Aborting the handle still cancels it; the call's signal stopped counting when the question was stored.
    this.suspendedHandles.set(outcome.streamId, stream);
    // Held first, so a cancel that waits for a pending continuation still finds this handle.
    if (requested !== undefined) void this.cancelHeld(stream, requested, runtime);
  }
  private holds(stream: Stream): boolean {
    return this.suspendedHandles.get(stream.id!) === stream && !this.active.has(stream.id!);
  }
  /** Cancel through a suspended handle once pending continuations settle: admitted, they took the handle over. */
  private cancelHeld(stream: Stream, reason: string, runtime: ExecutionRuntime): Promise<void> {
    const pending = [...this.admitting].filter(([sink]) => sink.stream.threadId === stream.threadId).map(([, settled]) => settled);
    const done = pending.length
      ? Promise.all(pending).then(() => (this.holds(stream) ? this.cancelHeld(stream, reason, runtime) : undefined))
      : this.cancelSuspended(stream, reason, runtime);
    this.cancellations.set(stream, done);
    return done;
  }
  private cancelSuspended(stream: Stream, reason: string, runtime: ExecutionRuntime): Promise<void> {
    this.suspendedHandles.delete(stream.id!);
    return this.cancelStream(stream.threadId, stream.id!, reason).catch((error) =>
      runtime.report(errorInfo(error)),
    );
  }
  /** @internal Cancel a Session's running stream. Resolves true once it ended, or false at once where the caller cannot wait. */
  async abortSessionStream(stream: Stream, reason: string): Promise<boolean> {
    const ended = this.endStream(stream, reason);
    // A handler of this execution's awaited hooks cannot wait for the end it delays (shortcut: any running hook skips the wait, so an abort from another caller then resolves once accepted).
    if (this.hooksRunning.has(stream.threadId)) {
      void ended.catch((error) => this.runtime().report(errorInfo(error)));
      return false;
    }
    await ended;
    return true;
  }
  /** Cancel a running stream; resolves once the cancel is committed, and rejects when it was not. */
  private async endStream(stream: Stream, reason: string): Promise<void> {
    await this.stop(stream, reason);
    // One that ended suspended is cancelled through its handle.
    await this.cancellations.get(stream);
  }
  private async stop(stream: Stream, reason: string): Promise<void> {
    stream.abort(reason);
    // The cancel is committed once the outcome settles. A failed admission leaves nothing to end.
    const outcome = await Promise.race([this.admissionFailures.get(stream), this.outcomes.get(stream)]);
    // Not cancelled: storage failed while a tool ran, so it needs a recover.
    if (outcome && outcome.status === INTERRUPTED_STATUS && outcome.error) throw errorFromInfo(outcome.error);
  }
  /** @internal */ async cancel(
    threadId: string,
    streamId: string,
    reason = DEFAULT_CANCEL_REASON,
    target: DeliveryTarget = { kind: "observer", observe: () => { } },
    context: Pick<ExecutionRequest, "session" | "thread"> = {},
  ): Promise<void> {
    const running = this.active.get(streamId);
    // Another Session runs it: end that run, and cancel what it leaves waiting. Its handle's own cancel would wait for this one.
    if (running) {
      await this.stop(running.sink.stream, reason);
      return running.stream.status === SUSPENDED_STATUS ? this.cancel(threadId, streamId, reason, target, context) : undefined;
    }
    return cancelRetained(this, threadId, reason, (runtime) =>
      cancel(
        this.executionContext(runtime ?? this.runtime()),
        threadId,
        streamId,
        reason,
        target,
        context,
      ),
    ).then(() => {
      this.suspendedHandles.delete(streamId);
      this.reservedStreamIds.delete(streamId);
      releaseSignals(this, streamId, { status: "cancelled" });
    }, (error) => {
      // Another Session's continuation was on its way and has taken it over.
      if (this.active.has(streamId)) return this.cancel(threadId, streamId, reason, target, context);
      throw error;
    });
  }
  async shutdown(): Promise<void> {
    this.askAgain();
    this.closed = true;
    // Also those not active yet: an answer on its way must not run its tool first.
    // An error with a code: where the engine or a provider throws the reason, the run records that code.
    const disposed = new BeavoryError(ERROR_CODE.CANCELLED, "Controller disposed");
    for (const controller of this.jobs.values()) controller.abort(disposed);
    await Promise.allSettled([...this.jobs.keys()]);
    // Also those the executions above started as they ended suspended.
    for (const [threadId, { done }] of this.canceling) await this.outlast(threadId, done);
    await clearSignals(this);
    await closeStandalone(this);
    this.pendingModels.clear();
    this.reservedStreamIds.clear();
    this.suspendedHandles.clear();
    this.releaseId();
  }
}
