import type { z } from "zod";
import { requireId, type JsonObject, type JsonValue } from "@tessar/core";
import { GRAPH_ERROR_CODE, graphError } from "./errors.js";
import { CHECKPOINT_VERSION, checkMaxSteps, checkStepLimit, execute, type Resumed } from "./engine.js";
import { GRAPH_EVENT, type GraphCheckpoint, type GraphEvent, type GraphResult, type RunOptions } from "./events.js";
import { interruptionKey, type NodeInterruption, type Suspend } from "./interruption.js";
import { jsonSchema } from "./json-schema.js";
import { initialState, type StateOf, type StateShape, type UpdateOf } from "./state.js";

/** What a client needs to show a graph, start it and answer its interruptions. */
export interface GraphDescription {
  id: string;
  nodes: string[];
  mermaid: string;
  inputSchema: JsonObject | null;
  interruptions: { id: string; version: number; responseSchema: JsonObject }[];
}

export const END = "__end__";
export const START = "__start__";
export type End = typeof END;

export interface NodeContext {
  readonly signal: AbortSignal;
  readonly step: number;
  emit(data: unknown): void;
  suspend<P extends JsonValue>(definition: NodeInterruption<any, P, any>, payload: P): Suspend;
}
type Awaitable<T> = T | Promise<T>;
export type NodeFn<S, U> = (state: Readonly<S>, ctx: NodeContext) => Awaitable<U | void | Suspend>;
export type RouteFn<S> = (state: Readonly<S>) => string | readonly string[];

export type EdgeDefinition =
  | { readonly kind: "plain"; readonly from: string; readonly to: readonly string[] }
  | { readonly kind: "route"; readonly from: string; readonly route: RouteFn<any>; readonly targets: readonly string[] };
export interface JoinDefinition { readonly sources: readonly string[]; readonly to: string }

/** A run's snapshot of the definition; kept in declarations because engine.d.ts references it. */
export interface GraphDefinition {
  readonly id: string;
  readonly reducers: StateShape;
  readonly nodes: ReadonlyMap<string, NodeFn<any, any>>;
  readonly edges: readonly EdgeDefinition[];
  readonly joins: readonly JoinDefinition[];
  readonly start: readonly string[];
  readonly interruptions: ReadonlyMap<string, NodeInterruption>;
}

export interface GraphOptions<R extends StateShape> {
  id: string;
  state: R;
  /** Parses run input; describe() exposes its input side as JSON Schema. */
  inputSchema?: z.ZodType<Partial<StateOf<R>>>;
}

type Events<R extends StateShape> = GraphEvent<StateOf<R>, UpdateOf<R>>;
const RESERVED = new Set<string>([END, START]);
const SAFE_MERMAID_ID = /^[A-Za-z0-9_-]+$/;
/** Lowercase `end` closes a Mermaid block, so it cannot be a node id. */
const MERMAID_KEYWORD = "end";

export class Graph<R extends StateShape, N extends string = never> {
  readonly id: string;
  readonly #reducers: R;
  readonly #input?: z.ZodType<Partial<StateOf<R>>>;
  readonly #inputJsonSchema: JsonObject | null;
  readonly #nodes = new Map<string, NodeFn<any, any>>();
  readonly #edges: EdgeDefinition[] = [];
  readonly #joins: JoinDefinition[] = [];
  readonly #interruptions = new Map<string, NodeInterruption>();
  #start?: readonly string[];

  constructor(options: GraphOptions<R>) {
    this.id = requireId(options.id, "graph id");
    this.#reducers = options.state;
    this.#input = options.inputSchema;
    this.#inputJsonSchema = options.inputSchema ? jsonSchema(options.inputSchema) : null;
  }

  node<K extends string>(name: K, fn: NodeFn<StateOf<R>, UpdateOf<R>>): Graph<R, N | K> {
    requireId(name, "node name");
    if (RESERVED.has(name)) graphError(GRAPH_ERROR_CODE.INVALID, "Reserved node name: " + name);
    if (this.#nodes.has(name)) graphError(GRAPH_ERROR_CODE.INVALID, "Duplicate node: " + name);
    this.#nodes.set(name, fn);
    return this as unknown as Graph<R, N | K>;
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
  interruption(definition: NodeInterruption<any, any, UpdateOf<R>>): this {
    const key = interruptionKey(definition.id, definition.version);
    if (this.#interruptions.has(key)) graphError(GRAPH_ERROR_CODE.INVALID, "Duplicate interruption: " + key);
    this.#interruptions.set(key, definition);
    return this;
  }

  nodes(): readonly string[] {
    return [...this.#nodes.keys()];
  }

  describe(): GraphDescription {
    return {
      id: this.id,
      nodes: [...this.#nodes.keys()],
      mermaid: this.toMermaid(),
      inputSchema: this.#inputJsonSchema,
      interruptions: [...this.#interruptions.values()].map(({ id, version, responseJsonSchema }) => ({ id, version, responseSchema: responseJsonSchema })),
    };
  }

  parseInput(input: unknown): Partial<StateOf<R>> {
    let value = input;
    if (this.#input) {
      try { value = this.#input.parse(input); }
      catch (error) { graphError(GRAPH_ERROR_CODE.INVALID_INPUT, "Invalid graph input", undefined, error); }
    }
    initialState(this.#reducers, value as Partial<StateOf<R>>);
    return value as Partial<StateOf<R>>;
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
      edges: [...this.#edges],
      joins: [...this.#joins],
      start: [...this.#start],
      interruptions: new Map(this.#interruptions),
    };
  }

  stream(input: Partial<StateOf<R>>, options?: RunOptions): AsyncGenerator<Events<R>, void> {
    return this.streamParsed(this.parseInput(input), options);
  }

  /** @internal Runs input that `parseInput` already accepted; wiring and options are checked before it returns. */
  streamParsed(input: Partial<StateOf<R>>, options?: RunOptions): AsyncGenerator<Events<R>, void> {
    const definition = this.validate();
    checkMaxSteps(options);
    const state = initialState(this.#reducers, input);
    const active = [...definition.nodes.keys()].filter((node) => definition.start.includes(node));
    return execute(definition, { state, step: 0, active, joins: definition.joins.map(() => new Set<string>()) }, options) as AsyncGenerator<Events<R>, void>;
  }

  async run(input: Partial<StateOf<R>>, options?: RunOptions): Promise<GraphResult<StateOf<R>, UpdateOf<R>>> {
    return finalResult(this.stream(input, options));
  }

  /** Validates a checkpoint against this graph and parses every answer; changes nothing. */
  parseAnswers(checkpoint: GraphCheckpoint, answers: Record<string, unknown>): Map<string, unknown> {
    const invalid: (message: string, cause?: unknown) => never = (message, cause) => graphError(GRAPH_ERROR_CODE.INVALID_RESUME, message, undefined, cause);
    if (!checkpoint || typeof checkpoint !== "object" || checkpoint.version !== CHECKPOINT_VERSION) invalid("Unsupported checkpoint");
    if (checkpoint.graphId !== this.id) invalid("Checkpoint belongs to graph " + String(checkpoint.graphId));
    if (!answers || typeof answers !== "object" || Array.isArray(answers)) invalid("Answers must be an object keyed by interrupt id");
    const { nodes, suspended } = checkpoint.pending ?? {};
    if (!Array.isArray(nodes) || !Array.isArray(suspended) || !suspended.length) invalid("Checkpoint has no pending interrupts");
    for (const node of [...nodes, ...suspended.map((entry) => entry.node)])
      if (!this.#nodes.has(node)) invalid("Checkpoint names an unknown node: " + node);
    const ids = new Set(suspended.map((entry) => entry.id));
    for (const id of Object.keys(answers)) if (!ids.has(id)) invalid("No pending interrupt: " + id);
    const parsed = new Map<string, unknown>();
    for (const entry of suspended) {
      const interruption = this.#interruptions.get(interruptionKey(entry.interruption.id, entry.interruption.version));
      if (!interruption) invalid(`Interruption is not registered: ${entry.interruption.id}@${entry.interruption.version}`);
      if (!Object.hasOwn(answers, entry.id)) invalid("Missing answer for interrupt " + entry.id);
      try { parsed.set(entry.id, interruption.responseSchema.parse(answers[entry.id])); }
      catch (error) { invalid("Invalid answer for interrupt " + entry.id, error); }
    }
    return parsed;
  }

  resumeStream(checkpoint: GraphCheckpoint, answers: Record<string, unknown>, options?: RunOptions): AsyncGenerator<Events<R>, void> {
    return this.resumeParsed(checkpoint, this.parseAnswers(checkpoint, answers), options);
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
      const interruption = definition.interruptions.get(interruptionKey(entry.interruption.id, entry.interruption.version))!;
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

  async resume(checkpoint: GraphCheckpoint, answers: Record<string, unknown>, options?: RunOptions): Promise<GraphResult<StateOf<R>, UpdateOf<R>>> {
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
