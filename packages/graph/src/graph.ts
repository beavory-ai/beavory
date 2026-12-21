import type { z } from "zod";
import { DATA_TARGET, fail, parseData, requireId, requireSchema, type JsonObject, type JsonValue } from "@tessar/core";
import { GRAPH_ERROR_CODE, graphError, INVALID_CONFIGURATION } from "./errors.js";
import { CHECKPOINT_VERSION, checkMaxSteps, checkStepLimit, execute, type Resumed } from "./engine.js";
import { GRAPH_EVENT, type GraphCheckpoint, type GraphEvent, type GraphInterrupt, type GraphResult, type RunOptions } from "./events.js";
import { interruptionKey, type NodeInterruption, type PayloadArgs, type PayloadOutput, type PayloadSchema, type Suspend } from "./interruption.js";
import { jsonSchema } from "./json-schema.js";
import { initialState, stateSchemas, type InputOf, type StateOf, type StateShape, type UpdateOf } from "./state.js";

/** What a client needs to show a graph, start it and answer its interruptions. */
export interface GraphDescription {
  id: string;
  nodes: string[];
  mermaid: string;
  inputJsonSchema: JsonObject;
  interruptions: { id: string; version: number; payloadJsonSchema: JsonObject | null; responseJsonSchema: JsonObject }[];
}

export const END = "__end__";
export const START = "__start__";
export type End = typeof END;

type ProgressSchema = z.ZodType | undefined;
/** `S` is the node's progressSchema. */
export interface NodeContext<S extends ProgressSchema = undefined> {
  readonly signal: AbortSignal;
  readonly step: number;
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
export type NodeFn<S, U, Progress extends ProgressSchema = undefined> = (state: Readonly<S>, ctx: NodeContext<Progress>) => Awaitable<U | void | Suspend>;
export type RouteFn<S> = (state: Readonly<S>) => string | readonly string[];

export type EdgeDefinition =
  | { readonly kind: "plain"; readonly from: string; readonly to: readonly string[] }
  | { readonly kind: "route"; readonly from: string; readonly route: RouteFn<any>; readonly targets: readonly string[] };
export interface JoinDefinition { readonly sources: readonly string[]; readonly to: string }

/** A run's snapshot of the definition; kept in declarations because engine.d.ts references it. */
export interface GraphDefinition {
  readonly id: string;
  readonly reducers: StateShape;
  readonly nodes: ReadonlyMap<string, NodeFn<any, any, any>>;
  readonly progress: ReadonlyMap<string, z.ZodType>;
  readonly edges: readonly EdgeDefinition[];
  readonly joins: readonly JoinDefinition[];
  readonly start: readonly string[];
  readonly interruptions: ReadonlyMap<string, NodeInterruption>;
}

export interface GraphOptions<R extends StateShape> {
  id: string;
  /** One reducer per field; together they compose the run-input schema. */
  state: R;
}
/** A graph's run input: the input side of its composed state schema. */
export type GraphInput<G> = G extends Graph<infer R, any, any, any> ? InputOf<R> : never;
/** A graph's state as nodes read it: each field's schema output. */
export type GraphState<G> = G extends Graph<infer R, any, any, any> ? StateOf<R> : never;

/** An interrupt of a known interruption: `definitionId` and `payload` typed from its definition. */
export interface GraphInterruptView<DefinitionId extends string = string, Payload = JsonValue>
  extends Omit<GraphInterrupt, "definitionId" | "payload"> {
  definitionId: DefinitionId;
  payload: Payload;
}
type ViewOf<I> = I extends NodeInterruption<any, infer P, any, infer Id> ? GraphInterruptView<Id, PayloadOutput<P>> : never;
/** One view per interruption registered on the graph, narrowed by `definitionId`; `GraphInterrupt` for an untyped graph. */
export type GraphInterruptOf<G> = G extends Graph<any, any, infer I, any> ? (0 extends 1 & I ? GraphInterrupt : ViewOf<I>) : GraphInterrupt;
type UntypedAnswer = { interrupt: { id: string }; value: JsonValue };
type AnswerOf<I> = 0 extends 1 & I
  ? UntypedAnswer
  : I extends NodeInterruption<infer R, any, any, infer Id> ? { interrupt: { id: string; definitionId: Id }; value: z.input<R> } : never;
/**
 * The answer to one interrupt: the interrupt, which a stored interrupt satisfies, and the value its responseSchema's
 * input allows. Correlated by `definitionId` on a typed graph; any JSON value by interrupt id otherwise.
 */
export type GraphAnswer<G = unknown> = G extends Graph<any, any, infer I, any> ? AnswerOf<I> : UntypedAnswer;

type Events<R extends StateShape> = GraphEvent<StateOf<R>, UpdateOf<R>>;
const RESERVED = new Set<string>([END, START]);
/** Core's codes for an answer to no pending interrupt and a checkpoint this graph cannot continue. */
const INTERRUPT_NOT_FOUND = "InterruptNotFound";
const RESUME_INCOMPATIBLE = "ResumeIncompatible";
const SAFE_MERMAID_ID = /^[A-Za-z0-9_-]+$/;
/** Lowercase `end` closes a Mermaid block, so it cannot be a node id. */
const MERMAID_KEYWORD = "end";

/** `R` state reducers, `N` node names, `I` registered interruptions, `P` each node's progressSchema. */
export class Graph<R extends StateShape, N extends string = never, I extends NodeInterruption = never, P = {}> {
  readonly id: string;
  readonly #reducers: R;
  readonly #inputJsonSchema: JsonObject;
  readonly #nodes = new Map<string, NodeFn<any, any, any>>();
  readonly #progress = new Map<string, z.ZodType>();
  readonly #edges: EdgeDefinition[] = [];
  readonly #joins: JoinDefinition[] = [];
  readonly #interruptions = new Map<string, NodeInterruption>();
  #start?: readonly string[];

  constructor(options: GraphOptions<R>) {
    this.id = requireId(options.id, "graph id");
    this.#reducers = options.state;
    this.#inputJsonSchema = jsonSchema(stateSchemas(options.state).input);
  }

  node<K extends string, S extends ProgressSchema = undefined>(
    name: K,
    fn: NodeFn<StateOf<R>, UpdateOf<R>, S>,
    options?: NodeOptions<S>,
  ): Graph<R, N | K, I, P & Record<K, S>> {
    requireId(name, "node name");
    if (RESERVED.has(name)) graphError(GRAPH_ERROR_CODE.INVALID, "Reserved node name: " + name);
    if (this.#nodes.has(name)) graphError(GRAPH_ERROR_CODE.INVALID, "Duplicate node: " + name);
    const progressSchema = options?.progressSchema;
    requireSchema(progressSchema, "progressSchema");
    this.#nodes.set(name, fn);
    if (progressSchema) this.#progress.set(name, progressSchema);
    return this as unknown as Graph<R, N | K, I, P & Record<K, S>>;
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
  interruption<D extends NodeInterruption<any, any, UpdateOf<R>>>(definition: D): Graph<R, N, I | D, P> {
    const key = interruptionKey(definition.id, definition.version);
    if (this.#interruptions.has(key)) graphError(GRAPH_ERROR_CODE.INVALID, "Duplicate interruption: " + key);
    this.#interruptions.set(key, definition);
    return this as unknown as Graph<R, N, I | D, P>;
  }

  nodes(): readonly string[] {
    return [...this.#nodes.keys()];
  }

  describe(): GraphDescription {
    return {
      id: this.id,
      nodes: [...this.#nodes.keys()],
      mermaid: this.toMermaid(),
      inputJsonSchema: this.#inputJsonSchema,
      interruptions: [...this.#interruptions.values()].map(({ id, version, payloadJsonSchema, responseJsonSchema }) => ({ id, version, payloadJsonSchema, responseJsonSchema })),
    };
  }

  /** Parses run input into the starting state; throws InvalidData (target `input`). */
  parseInput(input: unknown): StateOf<R> {
    return initialState(this.#reducers, input);
  }

  /** @internal Checks the wiring; every run calls it before any node runs. */
  validate(): GraphDefinition {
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

  stream(input: InputOf<R>, options?: RunOptions): AsyncGenerator<Events<R>, void> {
    return this.streamParsed(this.parseInput(input), options);
  }

  /** @internal Runs from a starting state `parseInput` returned; wiring and options are checked before it returns. */
  streamParsed(state: StateOf<R>, options?: RunOptions): AsyncGenerator<Events<R>, void> {
    const definition = this.validate();
    checkMaxSteps(options);
    const active = [...definition.nodes.keys()].filter((node) => definition.start.includes(node));
    return execute(definition, { state, step: 0, active, joins: definition.joins.map(() => new Set<string>()) }, options) as AsyncGenerator<Events<R>, void>;
  }

  async run(input: InputOf<R>, options?: RunOptions): Promise<GraphResult<StateOf<R>, UpdateOf<R>>> {
    return finalResult(this.stream(input, options));
  }

  /**
   * Validates a checkpoint against this graph and parses every answer; changes nothing. A checkpoint this graph cannot
   * continue is ResumeIncompatible, an unknown interrupt InterruptNotFound, a missing answer InvalidConfiguration and
   * an answer that fails its responseSchema InvalidData (target `response`).
   */
  parseAnswers(checkpoint: GraphCheckpoint, answers: readonly GraphAnswer[]): Map<string, unknown> {
    const incompatible = (message: string): never => fail(RESUME_INCOMPATIBLE, message);
    if (!checkpoint || typeof checkpoint !== "object" || checkpoint.version !== CHECKPOINT_VERSION) incompatible("Unsupported checkpoint");
    if (checkpoint.graphId !== this.id) incompatible("Checkpoint belongs to graph " + String(checkpoint.graphId));
    const { nodes, suspended } = checkpoint.pending ?? {};
    if (!Array.isArray(nodes) || !Array.isArray(suspended) || !suspended.length) incompatible("Checkpoint has no pending interrupts");
    for (const node of [...nodes, ...suspended.map((entry) => entry.node)])
      if (!this.#nodes.has(node)) incompatible("Checkpoint names an unknown node: " + node);
    const interruptions = suspended.map((entry) =>
      this.#interruptions.get(interruptionKey(entry.definitionId, entry.definitionVersion))
      ?? incompatible(`Interruption is not registered: ${entry.definitionId}@${entry.definitionVersion}`));
    if (!Array.isArray(answers)) fail(INVALID_CONFIGURATION, "Answers must be an array of { interrupt, value }");
    const given = new Map<string, unknown>();
    for (const answer of answers) {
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

  resumeStream(checkpoint: GraphCheckpoint, answers: readonly AnswerOf<I>[], options?: RunOptions): AsyncGenerator<Events<R>, void> {
    return this.resumeParsed(checkpoint, this.parseAnswers(checkpoint, answers as readonly GraphAnswer[]), options);
  }

  /** @internal Resumes with answers that `parseAnswers` already parsed, so `parse` runs once per resume. */
  resumeParsed(checkpoint: GraphCheckpoint, parsed: ReadonlyMap<string, unknown>, options?: RunOptions): AsyncGenerator<Events<R>, void> {
    const definition = this.validate();
    checkStepLimit(checkpoint, checkMaxSteps(options));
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
      step: checkpoint.step,
      active,
      joins: definition.joins.map((_join, index) => new Set(checkpoint.joins[index] ?? [])),
    };
    return execute(definition, cursor, options, resumed) as AsyncGenerator<Events<R>, void>;
  }

  async resume(checkpoint: GraphCheckpoint, answers: readonly AnswerOf<I>[], options?: RunOptions): Promise<GraphResult<StateOf<R>, UpdateOf<R>>> {
    return finalResult(this.resumeStream(checkpoint, answers, options));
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

async function finalResult<S, U>(events: AsyncIterable<GraphEvent<S, U>>): Promise<GraphResult<S, U>> {
  for await (const event of events)
    if (event.type === GRAPH_EVENT.COMPLETED || event.type === GRAPH_EVENT.SUSPENDED) return event.result;
  throw new Error("Graph stream ended without a result");
}
