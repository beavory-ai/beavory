import { Transport, HTTP_METHOD, resourceId, type BeavoryClientOptions, type RequestOptions } from "./transport.js";
import { AgentClient } from "./resources/agent.js";
import { GraphClient } from "./resources/graph.js";
import { EvalsClient } from "./resources/evals.js";
import type { AgentInfo, GraphInfo } from "./types.js";
import type { AnyRegistered, RegisteredAgents, RegisteredGraphs, UntypedAgent, UntypedGraph } from "./register.js";
import { RESOURCE } from "./resources/paths.js";

export class BeavoryClient {
  private readonly transport: Transport;
  /** The Evals registered on the server; every call answers 404 when it has none. */
  readonly evals: EvalsClient;
  constructor(options: BeavoryClientOptions) {
    this.transport = new Transport(options);
    this.evals = new EvalsClient(this.transport);
  }
  listAgents(options?: RequestOptions): Promise<readonly AgentInfo[]> { return this.transport.request(HTTP_METHOD.GET, [RESOURCE.AGENTS], options); }
  /**
   * Typed by id from the registered Beavory (see `Register`): a literal it does not register is a compile error, and an id
   * known only as a string (from `listAgents()`, say) may name any registered Agent. Any id without a `Register`.
   */
  getAgent<Id extends string>(id: string extends Id ? Id : never): AgentClient<AnyRegistered<RegisteredAgents, UntypedAgent>>;
  getAgent<Id extends keyof RegisteredAgents & string>(id: Id): AgentClient<RegisteredAgents[Id]>;
  getAgent(id: string): AgentClient<any> { return new AgentClient(this.transport, resourceId(id)); }
  listGraphs(options?: RequestOptions): Promise<readonly GraphInfo[]> { return this.transport.request(HTTP_METHOD.GET, [RESOURCE.GRAPHS], options); }
  /** Typed by id from the registered Beavory, like `getAgent`. */
  getGraph<Id extends string>(id: string extends Id ? Id : never): GraphClient<AnyRegistered<RegisteredGraphs, UntypedGraph>>;
  getGraph<Id extends keyof RegisteredGraphs & string>(id: Id): GraphClient<RegisteredGraphs[Id]>;
  getGraph(id: string): GraphClient<any> { return new GraphClient(this.transport, resourceId(id)); }
}
