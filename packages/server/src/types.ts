import type { Agent, Controller, Scope } from "@tessar/core";
import type { FastifyHttp2Options, FastifyHttp2SecureOptions, FastifyHttpOptions, FastifyHttpsOptions, FastifyInstance } from "fastify";
import type { Server as HttpServer } from "node:http";
import type { Server as HttpsServer } from "node:https";
import type { Http2Server, Http2SecureServer } from "node:http2";
import type { Tessar } from "./tessar.js";
import type { AuthOptions } from "./auth.js";

export interface ServerOptions<User = unknown> {
  auth?: AuthOptions<User>;
  prefix?: string;
  openapiPath?: string;
  fastifyOptions?: FastifyHttpOptions<HttpServer> | FastifyHttpsOptions<HttpsServer> |
    FastifyHttp2Options<Http2Server> | FastifyHttp2SecureOptions<Http2SecureServer>;
  configure?: (app: FastifyInstance) => void | Promise<void>;
}
export type TessarRequestHandler = (request: Request) => Promise<Response>;
export interface TessarServerOptions<App> {
  app: App;
  tessar: Tessar<any>;
  prefix?: string;
  openapiPath?: string;
}
/** What the server reads from a `@tessar/graph` Graph; structural so the server needs `@tessar/graph` only when graphs are registered. */
export interface ServerGraphDescription {
  id: string;
  nodes: string[];
  mermaid: string;
  inputJsonSchema: Record<string, unknown>;
  contextJsonSchema: Record<string, unknown> | null;
  interruptions: { id: string; version: number; payloadJsonSchema: Record<string, unknown> | null; responseJsonSchema: Record<string, unknown> }[];
}
/** What the server passes to `stream`: the registered store and the request's options. */
export interface ServerGraphCallOptions {
  store?: ServerGraphStore;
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
/** The `GraphStore` methods of `@tessar/graph`; the store stays developer-owned and is never closed by Tessar. */
export interface ServerGraphStore {
  create: StoreMethod; claim: StoreMethod; step: StoreMethod; finish: StoreMethod; get: StoreMethod;
  list: StoreMethod; steps: StoreMethod; delete: StoreMethod; close: StoreMethod;
}
export interface GraphRegistration {
  graph: ServerGraph;
  store: ServerGraphStore;
}
export interface TessarOptions<User = unknown> {
  agents?: readonly Agent[];
  controllers?: readonly Controller[];
  graphs?: readonly GraphRegistration[];
  server?: ServerOptions<User>;
}
