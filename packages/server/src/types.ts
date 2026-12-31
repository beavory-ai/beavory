import type {
  Agent, Controller, ContextInput, ContextOutput, InterruptAnswer, InterruptOf, JsonObject, JsonValue, SchemaOutput, Scope, StorageBackend, Tool, ToolMap, ToolNameOf,
} from "@beavory/core";
import type { FastifyHttp2Options, FastifyHttp2SecureOptions, FastifyHttpOptions, FastifyHttpsOptions, FastifyInstance } from "fastify";
import type { Server as HttpServer } from "node:http";
import type { Server as HttpsServer } from "node:https";
import type { Http2Server, Http2SecureServer } from "node:http2";
import type { Beavory } from "./beavory.js";
import type { AuthOptions } from "./auth.js";

export interface ServerOptions<User extends object = object> {
  auth?: AuthOptions<User>;
  prefix?: string;
  openapiPath?: string;
  /** `false` replaces the text of server-side errors in answers, for callers who must not see it. Default `true`. */
  exposeErrors?: boolean;
  /** Whether callers may attach and detach the plugins of a running Controller. Default `true` without `auth`, `false` with it. */
  managePlugins?: boolean;
  fastifyOptions?: FastifyHttpOptions<HttpServer> | FastifyHttpsOptions<HttpsServer> |
  FastifyHttp2Options<Http2Server> | FastifyHttp2SecureOptions<Http2SecureServer>;
  configure?: (app: FastifyInstance) => void | Promise<void>;
}
export type BeavoryRequestHandler = (request: Request) => Promise<Response>;
export interface BeavoryServerOptions<App> {
  app: App;
  beavory: Beavory;
  prefix?: string;
  openapiPath?: string;
}
/** What the server reads from a `@beavory/graph` Graph; structural so the server needs `@beavory/graph` only when graphs are registered. */
export interface ServerGraphDescription {
  id: string;
  nodes: string[];
  mermaid: string;
  inputJsonSchema: Record<string, unknown>;
  contextJsonSchema: Record<string, unknown> | null;
  interruptions: { id: string; version: number; payloadJsonSchema: Record<string, unknown> | null; responseJsonSchema: Record<string, unknown> }[];
}
/** What the server passes to `stream`: the request's options. */
export interface ServerGraphCallOptions {
  scope?: Scope;
  runId?: string;
  maxSteps?: number;
  /**
   * The request's context, if any, which the graph's contextSchema parses. Typed as a required `never` so that every
   * Graph's `stream` accepts these options, whatever context its schema takes or requires.
   */
  context: never;
  signal?: AbortSignal;
}
export interface ServerGraph {
  readonly id: string;
  describe(): ServerGraphDescription;
  /** `Graph.stream`: run input or `{ resume: { runId, answers } }`; events carry a `type`, which the server forwards as SSE. */
  stream(input: unknown, options: ServerGraphCallOptions): AsyncIterable<{ type: string }>;
}
type StoreMethod = (...args: any[]) => Promise<any>;
/**
 * A storage object: `MemoryStorage`, one of a database package, or your own with the parts that what you register needs:
 * `state` for Controllers, `graph` for graphs, `evals` for evals. It stays yours; Beavory never closes it.
 */
export interface ServerStorage {
  state?(): Promise<StorageBackend>;
  graph?(): Promise<object>;
  evals?(): Promise<object>;
}
type EvalOperations<K extends string> = { [Operation in K]: StoreMethod };
/** What the server uses of an `Evals` of `@beavory/evals`; structural, as graphs are. */
export interface ServerEvals {
  /** Each must be registered in the same Beavory. */
  readonly agents: readonly AnyAgent[];
  readonly datasets: EvalOperations<"create" | "get" | "list" | "update" | "delete">;
  readonly cases: EvalOperations<"create" | "createFromRun" | "get" | "list" | "update" | "delete">;
  readonly scorers: EvalOperations<"list">;
  readonly experiments: EvalOperations<"start" | "get" | "list" | "results" | "answer" | "continue" | "cancel" | "compare" | "delete">;
  /** Without `run`: a pass spends money on its own schedule, not on a request. */
  readonly monitor: EvalOperations<"scores" | "summary" | "delete">;
  readonly feedback: EvalOperations<"create">;
  /** Called on shutdown: it stops running experiments, which can then continue, and passes of monitors. */
  close(): Promise<void>;
}
export interface BeavoryOptions<
  A extends readonly AnyAgent[] = readonly Agent[],
  C extends readonly AnyController[] = readonly Controller[],
  G extends readonly ServerGraph[] = readonly ServerGraph[],
  User extends object = object,
> {
  /** Keeps what the Controllers, graphs and evals store that have no `storage` of their own; without it all of them use memory. */
  storage?: ServerStorage;
  agents?: A;
  controllers?: C;
  graphs?: G;
  evals?: ServerEvals;
  server?: ServerOptions<User>;
}

type AnyAgent = Agent<any, any, any>;
type AnyController = Controller<any>;
/** Every Agent a Beavory registers: directly and through its Controllers. */
type RegisteredAgent<A extends readonly AnyAgent[], C extends readonly AnyController[]> = A[number] | C[number]["agent"];
export type AgentIdOf<A extends readonly AnyAgent[], C extends readonly AnyController[]> = RegisteredAgent<A, C>["id"];
/** The registered Agent with id `Id`; an Agent whose id is typed only as a string matches every id. */
export type AgentById<A extends readonly AnyAgent[], C extends readonly AnyController[], Id extends string> =
  RegisteredAgent<A, C> extends infer X ? X extends AnyAgent ? Id extends X["id"] ? X : never : never : never;
export type GraphIdOf<G extends readonly ServerGraph[]> = G[number]["id"];
/** The registered graph with id `Id`, its type kept. */
export type GraphById<G extends readonly ServerGraph[], Id extends string> =
  G[number] extends infer R ? R extends ServerGraph ? Id extends R["id"] ? R : never : never : never;

type ToolsOf<X> = X extends Agent<any, infer T, any> ? T & ToolMap : ToolMap;
type ToolTypes<X> = X extends Tool<infer I, any, any, infer S, any, infer P, any>
  ? { input: I; output: SchemaOutput<S, JsonValue>; progress: SchemaOutput<P, never> }
  : never;
type UntypedTool = { input: JsonValue; output: JsonValue; progress: JsonValue };
type AgentTypes<X> = {
  context: ContextInput<X>;
  contextOutput: ContextOutput<X>;
  interrupt: InterruptOf<X>;
  /** A resume answer: an interrupt and the value its responseSchema's input allows, correlated by kind and definitionId. */
  answer: InterruptAnswer<X, {}>;
  tools: string extends ToolNameOf<X> ? Record<string, UntypedTool> : { [K in keyof ToolsOf<X> & string]: ToolTypes<ToolsOf<X>[K]> };
};
/** A graph that does not declare its types (`@beavory/graph` does, in its type-only `"~types"`). */
type UntypedGraph = { input: JsonObject; state: JsonObject; context: JsonObject; interrupt: JsonObject & { id: string }; answer: { interrupt: { id: string }; value: JsonValue } };
type GraphTypes<X> = X extends { readonly "~types": infer T } ? T : UntypedGraph;
/**
 * The registered Agents' and graphs' types by id, as plain types: what callers pass as context, the interrupts, the
 * tools' input, output and progress, and each graph's input, state, context and interrupts. `@beavory/client` reads it
 * through its `Register`.
 */
export type BeavoryTypes<A extends readonly AnyAgent[], C extends readonly AnyController[], G extends readonly ServerGraph[]> = {
  agents: { [X in RegisteredAgent<A, C> as X["id"]]: AgentTypes<X> };
  graphs: { [R in G[number]as R["id"]]: GraphTypes<R> };
};
