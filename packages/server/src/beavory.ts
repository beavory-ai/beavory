import type { Agent, Controller } from "@beavory/core";
import { fields, invalid } from "./runtime/validation.js";
import { BeavoryServerError, SERVER_ERROR_CODE } from "./errors.js";
import { createRuntime, runtimeFor } from "./runtime/context.js";
import type { AgentById, AgentIdOf, GraphById, GraphIdOf, ServerGraph, ServerOptions, BeavoryOptions, BeavoryTypes } from "./types.js";
import { snapshotAuth } from "./http/access.js";
import type { SelfHost } from "./framework/self-host.js";

const DEFAULT_HOSTNAME = "127.0.0.1";
const DEFAULT_PORT = 4117;
const MAX_PORT = 65535;
/** `Otherwise` when nothing is registered, so a bare `Beavory` annotation (no registrations) takes every instance. */
type OrWhenNever<T, Otherwise> = [T] extends [never] ? Otherwise : T;

/**
 * Infers its registrations, so `getAgent` and `getGraph` are typed by id, and `User` from `server.auth.provider`
 * (`any` without auth, so a bare `Beavory` annotation takes every instance).
 */
export class Beavory<
  const A extends readonly Agent<any, any, any>[] = [],
  const C extends readonly Controller<any>[] = [],
  const G extends readonly ServerGraph[] = [],
  User extends object = any,
> {
  readonly server: Readonly<ServerOptions<User>>;
  /** Type-only: the registered Agents' and graphs' types, which `@beavory/client` reads through its `Register`. */
  declare readonly "~types": BeavoryTypes<A, C, G>;
  private listening = false;
  constructor(options: BeavoryOptions<A, C, G, User>) {
    fields(options, ["storage", "agents", "controllers", "graphs", "evals", "server"]);
    for (const list of [options.agents, options.controllers, options.graphs])
      if (list !== undefined && !Array.isArray(list)) invalid("Expected registration array");
    const config = options.server ?? {};
    fields(config, ["prefix", "openapiPath", "auth", "exposeErrors", "managePlugins", "fastifyOptions", "configure"]);
    const auth = snapshotAuth(config.auth);
    for (const name of ["exposeErrors", "managePlugins"] as const)
      if (config[name] !== undefined && typeof config[name] !== "boolean") invalid(`Expected server.${name} to be a boolean`);
    if (config.configure !== undefined && typeof config.configure !== "function") invalid("Expected server.configure to be a function");
    if (config.fastifyOptions !== undefined && (!config.fastifyOptions || typeof config.fastifyOptions !== "object" || Array.isArray(config.fastifyOptions)))
      invalid("Expected server.fastifyOptions to be an object");
    this.server = Object.freeze({ ...config, auth });
    createRuntime(this, options);
  }
  /** An Agent registered directly or through a Controller. */
  getAgent<Id extends AgentIdOf<A, C>>(id: Id): OrWhenNever<AgentById<A, C, Id>, Agent>;
  /**
   * An id known only as a string (from a request, say) may name any registered Agent; a literal must be registered.
   */
  getAgent<Id extends string>(id: string extends Id ? Id : never): OrWhenNever<A[number] | C[number]["agent"], Agent>;
  getAgent(id: string): Agent {
    const agent = runtimeFor(this).registry.agents.get(id);
    if (!agent) throw new BeavoryServerError(SERVER_ERROR_CODE.AGENT_NOT_FOUND, "Agent not found: " + id);
    return agent;
  }
  /** Every registered Agent once: Controllers' Agents, then those registered directly. */
  listAgents(): readonly Agent[] { return [...runtimeFor(this).registry.agents.values()]; }
  getController(id: string): Controller {
    const controller = runtimeFor(this).registry.controllers.get(id);
    if (!controller) throw new BeavoryServerError(SERVER_ERROR_CODE.CONTROLLER_NOT_FOUND, "Controller not found: " + id);
    return controller;
  }
  getGraph<Id extends GraphIdOf<G>>(id: Id): OrWhenNever<GraphById<G, Id>, ServerGraph>;
  /** An id known only as a string may name any registered graph; a literal must be registered. */
  getGraph<Id extends string>(id: string extends Id ? Id : never): OrWhenNever<G[number], ServerGraph>;
  getGraph(id: string): ServerGraph {
    const graph = runtimeFor(this).registry.graphs.get(id);
    if (!graph) throw new BeavoryServerError(SERVER_ERROR_CODE.GRAPH_NOT_FOUND, "Graph not found: " + id);
    return graph;
  }
  listGraphs(): readonly ServerGraph[] { return [...runtimeFor(this).registry.graphs.values()]; }
  shutdown(): Promise<void> { return runtimeFor(this).shutdown(); }
  /** Serves the runtime standalone on Fastify. To serve it inside an existing app, use an adapter instead. */
  async listen(port = DEFAULT_PORT, hostname = DEFAULT_HOSTNAME): Promise<SelfHost> {
    if (typeof hostname !== "string" || !hostname.trim() || !Number.isInteger(port) || port < 0 || port > MAX_PORT)
      invalid("Invalid listening address");
    // One standalone host per runtime: its shutdown() also shuts the runtime down. A failed start frees the slot.
    if (this.listening) throw new BeavoryServerError(SERVER_ERROR_CODE.ALREADY_LISTENING, "Beavory is already listening; listen() runs once");
    this.listening = true;
    try {
      const { startSelfHost } = await import("./framework/self-host.js");
      return await startSelfHost(this, port, hostname);
    } catch (error) {
      this.listening = false;
      throw error;
    }
  }
}
