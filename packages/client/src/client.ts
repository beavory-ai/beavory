import { Transport, HTTP_METHOD, resourceId, type TessarClientOptions, type RequestOptions } from "./transport.js";
import { AgentClient } from "./resources/agent.js";
import { GraphClient } from "./resources/graph.js";
import type { AgentInfo, GraphInfo } from "./types.js";
import type { RegisteredAgents, RegisteredGraphs } from "./register.js";
import { RESOURCE } from "./resources/paths.js";

export class TessarClient {
  private readonly transport: Transport;
  constructor(options: TessarClientOptions) { this.transport = new Transport(options); }
  listAgents(options?: RequestOptions): Promise<readonly AgentInfo[]> { return this.transport.request(HTTP_METHOD.GET, [RESOURCE.AGENTS], options); }
  /** Typed by id from the registered Tessar (see `Register`): an id it does not register is a compile error. Any id without one. */
  getAgent<Id extends keyof RegisteredAgents & string>(id: Id): AgentClient<RegisteredAgents[Id]> { return new AgentClient(this.transport, resourceId(id)); }
  listGraphs(options?: RequestOptions): Promise<readonly GraphInfo[]> { return this.transport.request(HTTP_METHOD.GET, [RESOURCE.GRAPHS], options); }
  /** Typed by id from the registered Tessar, like `getAgent`. */
  getGraph<Id extends keyof RegisteredGraphs & string>(id: Id): GraphClient<RegisteredGraphs[Id]> { return new GraphClient(this.transport, resourceId(id)); }
}
