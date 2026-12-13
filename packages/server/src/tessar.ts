import type { Agent, Controller } from "@tessar/core";
import { fields, invalid } from "./runtime/validation.js";
import { TessarServerError, SERVER_ERROR_CODE } from "./errors.js";
import { createRuntime, runtimeFor } from "./runtime/context.js";
import type { GraphRegistration, TessarOptions } from "./types.js";
import { snapshotAuth } from "./http/access.js";

export class Tessar<User = unknown> {
  readonly server: Readonly<NonNullable<TessarOptions<User>["server"]>>;
  constructor(options: TessarOptions<User>) {
    fields(options, ["agents", "controllers", "graphs", "server"]);
    for (const list of [options.agents, options.controllers, options.graphs])
      if (list !== undefined && !Array.isArray(list)) invalid("Expected registration array");
    const config = options.server ?? {};
    fields(config, ["hostname", "port", "prefix", "openapiPath", "auth", "fastifyOptions", "configure"]);
    const auth = snapshotAuth(config.auth);
    if (config.hostname !== undefined && (typeof config.hostname !== "string" || !config.hostname.trim()) ||
      config.port !== undefined && (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535)) invalid("Invalid listening address");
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
}
