import { z } from "zod";
import { DATA_TARGET, fail, parseData, requireId, requireSchema, type CallArguments, type ContextOption, type JsonObject, type JsonValue, type MemoryStorage } from "@beavory/core";
import { GRAPH_ERROR_CODE, graphError, INVALID_CONFIGURATION, BeavoryGraphError } from "./errors.js";
import { CHECKPOINT_VERSION, checkMaxSteps, checkNotAborted, route, unstored, type Resumed, type Start } from "./engine.js";
import {
  GRAPH_EVENT, type GraphCallOptions, type GraphCheckpoint, type GraphEventShape, type GraphInterrupt, type GraphOutcomeShape, type GraphResumeTarget,
} from "./events.js";
import { interruptionKey, type NodeInterruption, type PayloadArgs, type PayloadOutput, type PayloadSchema, type Suspend } from "./interruption.js";
import { jsonSchema } from "./json-schema.js";
import { jsonOf, persist, storedRun } from "./persist.js";
import { STORAGE, StorageChoice, type GraphStorage } from "./storage.js";
import { startState, stateOf, stateSchemas, type InputOf, type StateOf, type StateShape, type UpdateOf } from "./state.js";
import { GRAPH_RUN_STATUS, type GraphStore } from "./store.js";

/** What a client needs to show a graph, start it and answer its interruptions. */
export interface GraphDescription {
  id: string;
  nodes: string[];
  mermaid: string;
  inputJsonSchema: JsonObject;
  /** The contextSchema's input side; null without a contextSchema. */
  contextJsonSchema: JsonObject | null;
  interruptions: { id: string; version: number; payloadJsonSchema: JsonObject | null; responseJsonSchema: JsonObject }[];
}

export const END = "__end__";
export const START = "__start__";
export type End = typeof END;

type ProgressSchema = z.ZodType | undefined;
type ContextSchema = z.ZodType | undefined;
/** What nodes read as `ctx.context`: the contextSchema output, null without one. */
type ContextOf<C> = [C] extends [z.ZodType] ? z.output<C> : null;
/** What callers pass as `context`: the contextSchema input; nothing without one. */
type ContextInput<C> = [C] extends [z.ZodType] ? z.input<C> : never;
/** `S` is the node's progressSchema, `Context` the graph's parsed run context. */
export interface NodeContext<S extends ProgressSchema = undefined, Context = null> {
  readonly signal: AbortSignal;
  readonly step: number;
  /** The run's context parsed by the graph's contextSchema; null without one. A resume keeps it unless it passes a new one. */
  readonly context: Context;
  /** Sends a `node.progress` event with the value parsed by the node's progressSchema (any JSON without one); throws InvalidData (target `progress`). */
  progress(value: [S] extends [z.ZodType] ? z.input<S> : JsonValue): void;
  /** Pauses the run; the payload is parsed by the payloadSchema, and there is none without one. Throws InvalidData (target `payload`). */
  suspend<P extends PayloadSchema>(definition: NodeInterruption<any, P, any, any>, ...payload: PayloadArgs<P>): Suspend;
}
export interface NodeOptions<S extends ProgressSchema = undefined> {
  /** Parses each `ctx.progress()` value; the `node.progress` event carries the output. */
  progressSchema?: S;
}
type Awaitable<T> = T | Promise<T>;
export type NodeFn<S, U, Progress extends ProgressSchema = undefined, Context = null> = (state: Readonly<S>, ctx: NodeContext<Progress, Context>) => Awaitable<U | void | Suspend>;
export type RouteFn<S> = (state: Readonly<S>) => string | readonly string[];

export type EdgeDefinition =
  | { readonly kind: "plain"; readonly from: string; readonly to: readonly string[] }
  | { readonly kind: "route"; readonly from: string; readonly route: RouteFn<any>; readonly targets: readonly string[] };
export interface JoinDefinition { readonly sources: readonly string[]; readonly to: string }

/** A run's snapshot of the definition; kept in declarations because engine.d.ts references it. */
export interface GraphDefinition {
  readonly id: string;
  readonly reducers: StateShape;
  readonly nodes: ReadonlyMap<string, NodeFn<any, any, any, any>>;
  readonly progress: ReadonlyMap<string, z.ZodType>;
  readonly edges: readonly EdgeDefinition[];
  readonly joins: readonly JoinDefinition[];
  readonly start: readonly string[];
  readonly interruptions: ReadonlyMap<string, NodeInterruption>;
}

export interface GraphOptions<R extends StateShape, C extends ContextSchema = undefined, Id extends string = string> {
  /** Kept as a literal type, so a server and its client look the graph up by it. */
  id: Id;
  /** One reducer per field; together they compose the run-input schema. */
  state: R;
  /** Parses each run's `context` option; nodes read the output as `ctx.context`, and checkpoints keep it. */
  contextSchema?: C;
  /**
   * Stores each run, its steps and its outcome, so it can be resumed or recovered by `runId`. Without it that of the
   * `Beavory` it is registered in; a graph with neither stores nothing.
   */
  storage?: GraphStorage | MemoryStorage;
}
/** A graph's run input: the input side of its composed state schema. */
export type GraphInput<G> = G extends Graph<infer R, any, any, any, any> ? InputOf<R> : never;
/** A graph's state as nodes read it: each field's schema output. */
export type GraphState<G> = G extends Graph<infer R, any, any, any, any> ? StateOf<R> : never;

/** An interrupt of a known interruption: `definitionId` and `payload` typed from its definition. */
export interface GraphInterruptView<DefinitionId extends string = string, Payload = JsonValue>
  extends Omit<GraphInterrupt, "definitionId" | "payload"> {
  definitionId: DefinitionId;
  payload: Payload;
}
type ViewOf<I> = I extends NodeInterruption<any, infer P, any, infer Id> ? GraphInterruptView<Id, PayloadOutput<P>> : never;
/** One view per interruption registered on the graph, narrowed by `definitionId`; `GraphInterrupt` for an untyped graph. */
export type GraphInterruptOf<G> = G extends Graph<any, any, infer I, any, any> ? InterruptView<I> : GraphInterrupt;
type InterruptView<I> = 0 extends 1 & I ? GraphInterrupt : ViewOf<I>;
type UntypedAnswer = { interrupt: { id: string }; value: JsonValue };
type AnswerOf<I> = 0 extends 1 & I
  ? UntypedAnswer
  : I extends NodeInterruption<infer R, any, any, infer Id> ? { interrupt: { id: string; definitionId: Id }; value: z.input<R> } : never;
/**
 * The answer to one interrupt: the interrupt, which a stored interrupt satisfies, and the value its responseSchema's
 * input allows. Correlated by `definitionId` on a typed graph; any JSON value by interrupt id otherwise.
 */
export type GraphAnswer<G = unknown> = G extends Graph<any, any, infer I, any, any> ? AnswerOf<I> : UntypedAnswer;

/** Each node's `{ node, progress }` pair: its progressSchema output, any JSON without one. */
type ProgressOf<P> = { [K in keyof P & string]: { node: K; progress: P[K] extends z.ZodType ? z.output<P[K]> : JsonValue } }[keyof P & string];
type OutcomeOf<R extends StateShape, I> = GraphOutcomeShape<StateOf<R>, InterruptView<I>>;
type EventOf<R extends StateShape, P, I> = GraphEventShape<StateOf<R>, UpdateOf<R>, ProgressOf<P>, InterruptView<I>>;
type Event = GraphEventShape<any, any, { node: string; progress: JsonValue }, any>;
/** What `run` and `stream` take: run input, `{ resume }` to continue a suspended run, or `{ recover }` a crashed or failed one. */
type RunInput<R extends StateShape, I> = InputOf<R> | { resume: GraphResumeTarget<AnswerOf<I>> } | { recover: { runId: string } };
type Continuation = { resume: unknown } | { recover: unknown };
/** The input parameter for `In`: a resume or recover as given, or run input checked against the state's input, unknown keys included. */
type InputFor<In, R extends StateShape> = In extends Continuation ? In : InputOf<R>;
/**
 * The options for `In`, as the Agent's: a new run's `context` is required when the contextSchema has a required input
 * key; a resume's stays optional, because the checkpoint's or stored run's is kept unless given.
 */
type RunOptions<In, C> = [In] extends [Continuation]
  ? GraphCallOptions<ContextInput<C>>
  : GraphCallOptions<ContextInput<C>> & ([C] extends [z.ZodType] ? ContextOption<z.input<C>> : {});
/** Any graph's state or update: a field may be unset (`undefined`), so it is not typed as JSON. */
type AnyState = Readonly<Record<string, unknown>>;
/**
 * What `run` resolves with and the stream's last event carries; `GraphOutcome<typeof graph>` types `state` and
 * `interrupts` for that graph, and the default takes any graph's.
 */
export type GraphOutcome<G = unknown> = G extends Graph<infer R, any, infer I, any, any> ? OutcomeOf<R, I> : GraphOutcomeShape<AnyState, GraphInterrupt>;
/**
 * A `stream` event; `GraphEvent<typeof graph>` types state, updates and outcomes, and narrows `node.progress` by `node`.
 * The default takes any graph's.
 */
export type GraphEvent<G = unknown> = G extends Graph<infer R, any, infer I, infer P, any>
  ? EventOf<R, P, I>
  : GraphEventShape<AnyState, AnyState, { node: string; progress: JsonValue }, GraphInterrupt>;
const RESERVED = new Set<string>([END, START]);
/** `{ resume }` and `{ recover }` as the first argument continue a run, so no state field can have those names. */
const RESUME_KEY = "resume";
const RECOVER_KEY = "recover";
/** Core's codes for an answer to no pending interrupt and a checkpoint this graph cannot continue. */
const INTERRUPT_NOT_FOUND = "InterruptNotFound";
const RESUME_INCOMPATIBLE = "ResumeIncompatible";
const SAFE_MERMAID_ID = /^[A-Za-z0-9_-]+$/;
/** Lowercase `end` closes a Mermaid block, so it cannot be a node id. */
const MERMAID_KEYWORD = "end";
/** A run context is stored in runs and checkpoints, so the contextSchema output must be a JSON object. */
const CONTEXT_OBJECT = z.record(z.string(), z.unknown());

/**
 * `R` state reducers, `N` node names, `I` registered interruptions, `P` each node's progressSchema, `C` the contextSchema,
 * `Id` the graph id.
 */
export class Graph<R extends StateShape, N extends string = never, I extends NodeInterruption = never, P = {}, C extends ContextSchema = undefined, const Id extends string = string> {
  readonly id: Id;
  /** Type-only: what a server reads structurally, without importing this package, to type the graph over HTTP. */
  declare readonly "~types": { input: InputOf<R>; state: StateOf<R>; context: ContextInput<C>; interrupt: InterruptView<I>; answer: AnswerOf<I> };
  /** @internal Beavory hands its storage down here. */ readonly [STORAGE]: StorageChoice;
  readonly #reducers: R;
  readonly #inputJsonSchema: JsonObject;
  readonly #contextSchema: C | undefined;
  readonly #contextJsonSchema: JsonObject | null;
  readonly #nodes = new Map<string, NodeFn<any, any, any, any>>();
  readonly #progress = new Map<string, z.ZodType>();
  readonly #edges: EdgeDefinition[] = [];
  readonly #joins: JoinDefinition[] = [];
  readonly #interruptions = new Map<string, NodeInterruption>();
  #start?: readonly string[];

  constructor(options: GraphOptions<R, C, Id>) {
    this.id = requireId(options.id, "graph id") as Id;
    for (const key of [RESUME_KEY, RECOVER_KEY])
      if (Object.hasOwn(options.state ?? {}, key)) graphError(GRAPH_ERROR_CODE.INVALID, "Reserved state field: " + key);
    this[STORAGE] = new StorageChoice(options.storage);
    this.#reducers = options.state;
    this.#inputJsonSchema = jsonSchema(stateSchemas(options.state).input);
    requireSchema(options.contextSchema, "contextSchema");
    this.#contextSchema = options.contextSchema;
    this.#contextJsonSchema = options.contextSchema ? jsonSchema(options.contextSchema) : null;
  }

  node<K extends string, S extends ProgressSchema = undefined>(
    name: K,
    fn: NodeFn<StateOf<R>, UpdateOf<R>, S, ContextOf<C>>,
    options?: NodeOptions<S>,
  ): Graph<R, N | K, I, P & Record<K, S>, C, Id> {
    requireId(name, "node name");
    if (RESERVED.has(name)) graphError(GRAPH_ERROR_CODE.INVALID, "Reserved node name: " + name);
    if (this.#nodes.has(name)) graphError(GRAPH_ERROR_CODE.INVALID, "Duplicate node: " + name);
    const progressSchema = options?.progressSchema;
    requireSchema(progressSchema, "progressSchema");
    this.#nodes.set(name, fn);
    if (progressSchema) this.#progress.set(name, progressSchema);
    return this as unknown as Graph<R, N | K, I, P & Record<K, S>, C, Id>;
  }

  edge(from: readonly N[], to: N): this;
  edge(from: N, to: N | End | readonly N[]): this;
  edge<T extends N | End>(
    from: N,
    route: (state: Readonly<StateOf<R>>) => NoInfer<T> | readonly NoInfer<T>[],
    targets: readonly T[],
  ): this;
  edge(from: string | readonly string[], to: unknown, targets?: readonly string[]): this {
    if (Array.isArray(from)) {
      if (from.length < 2) graphError(GRAPH_ERROR_CODE.INVALID, "A join needs at least two sources");
      from.forEach((source) => this.#known(source));
      this.#joins.push({ sources: [...from], to: to as string });
      return this;
    }
    this.#known(from as string);
    if (typeof to === "function") {
      if (!Array.isArray(targets) || !targets.length)
        graphError(GRAPH_ERROR_CODE.INVALID, "A conditional edge needs its possible targets");
      this.#edges.push({ kind: "route", from: from as string, route: to as RouteFn<any>, targets: [...targets] });
    } else this.#edges.push({ kind: "plain", from: from as string, to: Array.isArray(to) ? [...to] : [to as string] });
    return this;
  }

  start(to: N | readonly N[]): this {
    this.#start = Array.isArray(to) ? [...to] : [to as string];
    return this;
  }

  /** Registers a resumable interruption; its `resolve` returns an update of this graph's state. */
  interruption<D extends NodeInterruption<any, any, UpdateOf<R>>>(definition: D): Graph<R, N, I | D, P, C, Id> {
    const key = interruptionKey(definition.id, definition.version);
    if (this.#interruptions.has(key)) graphError(GRAPH_ERROR_CODE.INVALID, "Duplicate interruption: " + key);
    this.#interruptions.set(key, definition);
    return this as unknown as Graph<R, N, I | D, P, C, Id>;
  }

  describe(): GraphDescription {
    return {
      id: this.id,
      nodes: [...this.#nodes.keys()],
      mermaid: this.toMermaid(),
      inputJsonSchema: this.#inputJsonSchema,
      contextJsonSchema: this.#contextJsonSchema,
      interruptions: [...this.#interruptions.values()].map(({ id, version, payloadJsonSchema, responseJsonSchema }) => ({ id, version, payloadJsonSchema, responseJsonSchema })),
    };
  }

  /**
   * Starts a run, or continues one with `{ resume }` or `{ recover }`, and resolves with its outcome, which the stream's
   * last event carries too. A node failure or an invalid update after the start resolves `failed`, the step limit
   * `stopped` and an abort `cancelled`; invalid definitions, options, input, context or answers, and store failures, reject.
   */
  async run<In extends RunInput<R, I>>(input: InputFor<In, R>, ...args: CallArguments<RunOptions<In, C>>): Promise<OutcomeOf<R, I>> {
    const [options = {}] = args as [GraphCallOptions?];
    let outcome: OutcomeOf<R, I> | undefined;
    for await (const event of this.#stream(input, options))
      if (event.type === GRAPH_EVENT.SUSPENDED || event.type === GRAPH_EVENT.END) outcome = event.outcome;
    if (!outcome) throw new Error("Graph stream ended without an outcome");
    return outcome;
  }

  /**
   * Streams a run: `graph.started` first, then step and node events, then one `graph.suspended` or `graph.end` with the
   * outcome `run` resolves with. Wiring, options, input, context and a checkpoint's answers are checked before it returns;
   * a stored run is read, created or claimed when iteration starts. Leaving the loop early only stops reading, as with an
   * Agent stream: the run goes on to its end, and aborting `signal` cancels it.
   */
  stream<In extends RunInput<R, I>>(input: InputFor<In, R>, ...args: CallArguments<RunOptions<In, C>>): AsyncGenerator<EventOf<R, P, I>, void> {
    const [options = {}] = args as [GraphCallOptions?];
    return detachable(this.#stream(input, options));
  }

  #stream(input: unknown, options: GraphCallOptions): AsyncGenerator<EventOf<R, P, I>, void> {
    const definition = this.#validate();
    checkMaxSteps(options);
    const { store } = this[STORAGE];
    if (!store && (options.runId !== undefined || options.scope !== undefined))
      fail(INVALID_CONFIGURATION, "runId and scope name a stored run; give the graph a storage");
    checkNotAborted(options.signal);
    const recover = recoverTargetOf(input);
    if (recover) {
      if (options.runId !== undefined) fail(INVALID_CONFIGURATION, "The runId option names a new run; a recover names its run in recover.runId");
      if (!store) fail(INVALID_CONFIGURATION, "Recovering by runId needs a graph with storage");
      return this.#recoverStored(store, definition, requireId(recover.runId, "run id"), options) as AsyncGenerator<EventOf<R, P, I>, void>;
    }
    const resume = resumeTargetOf(input);
    if (!resume) {
      const { input: parsed, state } = startState(this.#reducers, input);
      const context = this.#parseContext(options.context);
      const active = [...definition.nodes.keys()].filter((node) => definition.start.includes(node));
      const start: Start = { cursor: { state, context, step: 0, active, joins: definition.joins.map(() => new Set<string>()) } };
      if (!store) return unstored(definition, start, options) as AsyncGenerator<EventOf<R, P, I>, void>;
      const create = { graphId: this.id, runId: options.runId, scope: options.scope, input: jsonOf<JsonValue>(parsed), context };
      return storedRun(store, create, definition, start, options) as AsyncGenerator<EventOf<R, P, I>, void>;
    }
    if (options.runId !== undefined) fail(INVALID_CONFIGURATION, "The runId option names a new run; a resume names its run in resume.runId");
    if ("checkpoint" in resume) {
      if (store) fail(INVALID_CONFIGURATION, "This graph has storage; resume a stored run by resume.runId");
      return unstored(definition, this.#resumeStart(definition, resume.checkpoint, resume.answers, options), options) as AsyncGenerator<EventOf<R, P, I>, void>;
    }
    if (!store) fail(INVALID_CONFIGURATION, "Resuming by runId needs a graph with storage");
    return this.#resumeStored(store, definition, requireId(resume.runId, "run id"), resume.answers, options) as AsyncGenerator<EventOf<R, P, I>, void>;
  }

  /** Reads a suspended run, checks everything a resume needs, and only then claims it, so a rejected resume changes nothing. */
  async *#resumeStored(store: GraphStore, definition: GraphDefinition, runId: string, answers: readonly unknown[], options: GraphCallOptions): AsyncGenerator<Event, void> {
    const query = { scope: options.scope };
    const run = await store.get(this.id, runId, query);
    if (!run) return graphError(GRAPH_ERROR_CODE.RUN_NOT_FOUND, "Run not found: " + runId);
    if (run.status !== GRAPH_RUN_STATUS.SUSPENDED || !run.checkpoint)
      graphError(GRAPH_ERROR_CODE.RUN_CONFLICT, `Run ${runId} is ${run.status}, not suspended`);
    const start = this.#resumeStart(definition, run.checkpoint, answers, options);
    checkNotAborted(options.signal);
    const claimed = await store.claim(this.id, runId, run.version, query);
    const resumed = { pending: run.checkpoint.pending, context: start.cursor.context };
    yield* persist(store, claimed, definition, start, options, resumed);
  }

  /**
   * Reads a `failed` run, or a `running` run whose lease expired, replays its stored steps to find where it stopped, and
   * only then claims it, so a rejected recover changes nothing. The step it failed or crashed in runs again from the
   * state before it, as an Agent recover retries a failed execution; a failed or crashed resume suspends again.
   */
  async *#recoverStored(store: GraphStore, definition: GraphDefinition, runId: string, options: GraphCallOptions): AsyncGenerator<Event, void> {
    const query = { scope: options.scope };
    const run = await store.get(this.id, runId, query);
    if (!run) return graphError(GRAPH_ERROR_CODE.RUN_NOT_FOUND, "Run not found: " + runId);
    const crashed = run.status === GRAPH_RUN_STATUS.RUNNING && !(run.leaseExpiresAt && Date.parse(run.leaseExpiresAt) > Date.now());
    if (!crashed && run.status !== GRAPH_RUN_STATUS.FAILED)
      graphError(GRAPH_ERROR_CODE.RUN_CONFLICT, `Run ${runId} is ${run.status}, not failed or running with an expired lease`);
    const context = this.#resumeContext(run.context, options.context);
    // The stored input is already the schema's output, so it is not parsed again.
    const start: Start = {
      cursor: {
        state: stateOf(this.#reducers, (run.input ?? {}) as Record<string, unknown>), context, step: 0,
        active: [...definition.nodes.keys()].filter((node) => definition.start.includes(node)), joins: definition.joins.map(() => new Set<string>()),
      }
    };
    // Routes are replayed page by page, so only the latest step's state is held; they must be pure, as the engine requires.
    let cursor: string | undefined;
    do {
      const page = await store.steps(this.id, runId, { ...query, cursor });
      for (const step of page.items) {
        start.cursor.state = structuredClone(step.state);
        start.cursor.active = route(definition, start.cursor, step.nodes, graphError);
        start.cursor.step = step.index + 1;
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    // The engine decides how it ends: completed with nothing left to run, stopped past maxSteps.
    checkNotAborted(options.signal);
    const claimed = await store.claim(this.id, runId, run.version, query);
    yield* persist(store, claimed, definition, start, options, { pending: { nodes: [], updates: {}, suspended: [] }, context });
  }

  /**
   * Checks a checkpoint against this graph, parses every answer and the context, and builds where the run continues;
   * changes nothing. A checkpoint this graph cannot continue is ResumeIncompatible, an unknown interrupt
   * InterruptNotFound, a missing or duplicate answer InvalidConfiguration and an answer that fails its responseSchema
   * InvalidData (target `response`).
   */
  #resumeStart(definition: GraphDefinition, checkpoint: GraphCheckpoint, answers: readonly unknown[], options: GraphCallOptions): Start {
    const parsed = this.#parseAnswers(checkpoint, answers);
    const context = this.#resumeContext(checkpoint.context, options.context);
    const suspended = new Map(checkpoint.pending.suspended.map((entry) => [entry.node, entry]));
    const active = [...definition.nodes.keys()].filter((node) => checkpoint.pending.nodes.includes(node));
    const resumed: Resumed[] = active.map((node) => {
      const entry = suspended.get(node);
      if (!entry) return { node, value: structuredClone(checkpoint.pending.updates[node] ?? {}) };
      const interruption = definition.interruptions.get(interruptionKey(entry.definitionId, entry.definitionVersion))!;
      return { node, resolve: () => interruption.resolve(parsed.get(entry.id), entry.payload) };
    });
    const cursor = {
      state: structuredClone(checkpoint.state) as Record<string, unknown>,
      context,
      step: checkpoint.step,
      active,
      joins: definition.joins.map((_join, index) => new Set(checkpoint.joins[index] ?? [])),
    };
    return { cursor, resumed };
  }

  #parseAnswers(checkpoint: GraphCheckpoint, answers: readonly unknown[]): Map<string, unknown> {
    const incompatible = (message: string): never => fail(RESUME_INCOMPATIBLE, message);
    if (!checkpoint || typeof checkpoint !== "object" || checkpoint.version !== CHECKPOINT_VERSION) incompatible("Unsupported checkpoint");
    if (checkpoint.graphId !== this.id) incompatible("Checkpoint belongs to graph " + String(checkpoint.graphId));
    const { context } = checkpoint;
    if (context !== null && (typeof context !== "object" || Array.isArray(context))) incompatible("Checkpoint has no context object or null");
    if (context !== null && !this.#contextSchema) incompatible("Checkpoint has a context, but this graph has no contextSchema");
    const { nodes, suspended } = checkpoint.pending ?? {};
    if (!Array.isArray(nodes) || !Array.isArray(suspended) || !suspended.length) incompatible("Checkpoint has no pending interrupts");
    for (const node of [...nodes, ...suspended.map((entry) => entry.node)])
      if (!this.#nodes.has(node)) incompatible("Checkpoint names an unknown node: " + node);
    const interruptions = suspended.map((entry) =>
      this.#interruptions.get(interruptionKey(entry.definitionId, entry.definitionVersion))
      ?? incompatible(`Interruption is not registered: ${entry.definitionId}@${entry.definitionVersion}`));
    if (!Array.isArray(answers)) fail(INVALID_CONFIGURATION, "Answers must be an array of { interrupt, value }");
    const given = new Map<string, unknown>();
    for (const answer of answers as readonly UntypedAnswer[]) {
      const id = requireId(answer?.interrupt?.id, "interrupt id");
      if (!suspended.some((entry) => entry.id === id)) fail(INTERRUPT_NOT_FOUND, "No pending interrupt: " + id);
      if (given.has(id)) fail(INVALID_CONFIGURATION, "Duplicate answer for interrupt " + id);
      given.set(id, answer.value);
    }
    const parsed = new Map<string, unknown>();
    suspended.forEach(({ id }, index) => {
      if (!given.has(id)) fail(INVALID_CONFIGURATION, "Missing answer for interrupt " + id);
      parsed.set(id, parseData(interruptions[index]!.responseSchema, given.get(id), DATA_TARGET.RESPONSE, { interruptId: id }));
    });
    return parsed;
  }

  /** Parses a run's `context`; throws InvalidData (target `context`), or InvalidConfiguration for a context without a contextSchema. */
  #parseContext(context: unknown): JsonObject | null {
    if (!this.#contextSchema) {
      if (context !== undefined) fail(INVALID_CONFIGURATION, `Graph ${this.id} has no contextSchema, so it takes no context`);
      return null;
    }
    return parseData(CONTEXT_OBJECT, parseData(this.#contextSchema, context, DATA_TARGET.CONTEXT), DATA_TARGET.CONTEXT) as JsonObject;
  }

  /**
   * The context a resume or recover runs with: `context` parsed when given, else the stored one (a checkpoint's or a
   * run's). A stored run without a context for a graph that now has a contextSchema is ResumeIncompatible.
   */
  #resumeContext(stored: JsonObject | null, context: unknown): JsonObject | null {
    if (context !== undefined) return this.#parseContext(context);
    if (this.#contextSchema && stored === null)
      fail(RESUME_INCOMPATIBLE, "Checkpoint has no context, but this graph has a contextSchema; pass a context to resume");
    return structuredClone(stored);
  }

  /** Checks the wiring; every run calls it before any node runs. */
  #validate(): GraphDefinition {
    if (!this.#start?.length) graphError(GRAPH_ERROR_CODE.INVALID, "Graph has no start");
    const node = (name: string, allowEnd: boolean) => {
      if (!this.#nodes.has(name) && !(allowEnd && name === END))
        graphError(GRAPH_ERROR_CODE.INVALID, "Unknown node: " + name);
    };
    this.#start.forEach((name) => node(name, false));
    for (const edge of this.#edges) (edge.kind === "plain" ? edge.to : edge.targets).forEach((name) => node(name, true));
    for (const join of this.#joins) node(join.to, false);
    const sources = new Set([...this.#edges.map((edge) => edge.from), ...this.#joins.flatMap((join) => join.sources)]);
    for (const name of this.#nodes.keys())
      if (!sources.has(name)) graphError(GRAPH_ERROR_CODE.INVALID, "Node has no outgoing edge: " + name);
    return {
      id: this.id,
      reducers: this.#reducers,
      nodes: new Map(this.#nodes),
      progress: new Map(this.#progress),
      edges: [...this.#edges],
      joins: [...this.#joins],
      start: [...this.#start],
      interruptions: new Map(this.#interruptions),
    };
  }

  /** Mermaid flowchart text: solid arrows for plain edges, dashed for each conditional target. */
  toMermaid(): string {
    const names = [...this.#nodes.keys()];
    const safe = (name: string) => SAFE_MERMAID_ID.test(name) && name !== MERMAID_KEYWORD;
    // Names usable as ids keep them; generated ids skip every id already taken, so no two declarations share one.
    const used = new Set<string>([START, END, ...names.filter(safe)]);
    const unique = (base: string) => {
      let candidate = base;
      for (let suffix = 1; used.has(candidate); suffix++) candidate = `${base}_${suffix}`;
      used.add(candidate);
      return candidate;
    };
    const ids = new Map(names.map((name, index) => [name, safe(name) ? name : unique(`node_${index}`)]));
    const id = (name: string) => ids.get(name) ?? name;
    const lines = ["flowchart TD", `  ${START}((start))`, `  ${END}((end))`];
    for (const name of names) lines.push(`  ${id(name)}["${name.replaceAll('"', "#quot;")}"]`);
    for (const name of this.#start ?? []) lines.push(`  ${START} --> ${id(name)}`);
    for (const edge of this.#edges)
      if (edge.kind === "plain") for (const to of edge.to) lines.push(`  ${id(edge.from)} --> ${id(to)}`);
      else for (const to of edge.targets) lines.push(`  ${id(edge.from)} -.-> ${id(to)}`);
    this.#joins.forEach((join, index) => {
      const junction = unique(`join_${index}`);
      lines.push(`  ${junction}(( ))`);
      for (const source of join.sources) lines.push(`  ${id(source)} --> ${junction}`);
      lines.push(`  ${junction} --> ${id(join.to)}`);
    });
    return lines.join("\n");
  }

  #known(name: string): void {
    if (!this.#nodes.has(name)) graphError(GRAPH_ERROR_CODE.INVALID, "Unknown node: " + name);
  }
}

/**
 * `events`, read by the caller; once the caller stops reading (`return()`), they are read to their end without it, so
 * the run finishes and its store keeps the outcome. A stored run records a node failure; a store failure nobody reads is
 * logged, as the server logs one, except the conflict of a writer another writer fenced, which leaves the run to it.
 */
async function* detachable<E>(events: AsyncGenerator<E, void>): AsyncGenerator<E, void> {
  let ended = false;
  try {
    for (let next = await events.next(); !next.done; next = await events.next()) yield next.value;
    ended = true;
  } catch (error) {
    ended = true;
    throw error;
  } finally {
    if (!ended) void (async () => { for await (const _event of events); })().catch((error) => {
      if (!BeavoryGraphError.isInstance(error) || error.code !== GRAPH_ERROR_CODE.RUN_CONFLICT) console.error(error);
    });
  }
}

/** The run `{ recover: { runId } }` names, or undefined for other input; anything else beside or inside it is InvalidConfiguration. */
function recoverTargetOf(input: unknown): { runId: string } | undefined {
  if (!input || typeof input !== "object" || !Object.hasOwn(input, RECOVER_KEY)) return undefined;
  const target = (input as { recover: unknown }).recover;
  if (Object.keys(input).length !== 1 || !target || typeof target !== "object" || Object.keys(target).join() !== "runId")
    fail(INVALID_CONFIGURATION, "recover takes only { runId }");
  return target as { runId: string };
}

/** The resume target of `{ resume }`, or undefined for run input; a malformed target is InvalidConfiguration. */
function resumeTargetOf(input: unknown): { runId: string; answers: readonly unknown[] } | { checkpoint: GraphCheckpoint; answers: readonly unknown[] } | undefined {
  if (!input || typeof input !== "object" || !Object.hasOwn(input, RESUME_KEY)) return undefined;
  const target = (input as { resume: unknown }).resume as Record<string, unknown> | null;
  if (!target || typeof target !== "object" || Object.hasOwn(target, "runId") === Object.hasOwn(target, "checkpoint"))
    fail(INVALID_CONFIGURATION, "resume takes { runId, answers } or { checkpoint, answers }");
  return target as { runId: string; answers: readonly unknown[] };
}
