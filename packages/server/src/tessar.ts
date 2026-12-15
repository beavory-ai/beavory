import type { Agent, Controller } from "@tessar/core";
import { fields, invalid } from "./runtime/validation.js";
import { TessarServerError, SERVER_ERROR_CODE } from "./errors.js";
import { createRuntime, runtimeFor } from "./runtime/context.js";
import type { GraphRegistration, TessarOptions } from "./types.js";
import { snapshotAuth } from "./http/access.js";
import type { SelfHost } from "./framework/self-host.js";

const DEFAULT_HOSTNAME = "127.0.0.1";
const DEFAULT_PORT = 4117;
const MAX_PORT = 65535;

export class Tessar<User = unknown> {
  readonly server: Readonly<NonNullable<TessarOptions<User>["server"]>>;
  private listening = false;
  constructor(options: TessarOptions<User>) {
    fields(options, ["agents", "controllers", "graphs", "server"]);
    for (const list of [options.agents, options.controllers, options.graphs])
      if (list !== undefined && !Array.isArray(list)) invalid("Expected registration array");
    const config = options.server ?? {};
    fields(config, ["prefix", "openapiPath", "auth", "fastifyOptions", "configure"]);
    const auth = snapshotAuth(config.auth);
    if (config.configure !== undefined && typeof config.configure !== "function") invalid("Expected server.configure to be a function");
    if (config.fastifyOptions !== undefined && (!config.fastifyOptions || typeof config.fastifyOptions !== "object" || Array.isArray(config.fastifyOptions)))
      invalid("Expected server.fastifyOptions to be an object");
    this.server = Object.freeze({ ...config, auth });
    createRuntime(this, options);
  }
  getAgent(id: string): Agent {
    const runtime = runtimeFor(this);
    const agent = runtime.registry.agents.get(id);
    if (!agent) throw new TessarServerError(SERVER_ERROR_CODE.AGENT_NOT_FOUND, "Agent not found: " + id);
    return agent;
  }
  getController(id: string): Controller {
    const controller = runtimeFor(this).registry.controllers.get(id);
    if (!controller) throw new TessarServerError(SERVER_ERROR_CODE.CONTROLLER_NOT_FOUND, "Controller not found: " + id);
    return controller;
  }
  getGraph(id: string): GraphRegistration {
    const registration = runtimeFor(this).registry.graphs.get(id);
    if (!registration) throw new TessarServerError(SERVER_ERROR_CODE.GRAPH_NOT_FOUND, "Graph not found: " + id);
    return registration;
  }
  listGraphs(): readonly GraphRegistration[] { return [...runtimeFor(this).registry.graphs.values()]; }
  shutdown(): Promise<void> { return runtimeFor(this).shutdown(); }
  /** Serves the runtime standalone on Fastify. To serve it inside an existing app, use an adapter instead. */
  async listen(port = DEFAULT_PORT, hostname = DEFAULT_HOSTNAME): Promise<SelfHost> {
    if (typeof hostname !== "string" || !hostname.trim() || !Number.isInteger(port) || port < 0 || port > MAX_PORT)
      invalid("Invalid listening address");
    // One standalone host per runtime: its shutdown() also shuts the runtime down. A failed start frees the slot.
    if (this.listening) throw new TessarServerError(SERVER_ERROR_CODE.ALREADY_LISTENING, "Tessar is already listening; listen() runs once");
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
