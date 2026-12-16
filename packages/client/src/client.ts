import { Transport, HTTP_METHOD, resourceId, type TessarClientOptions, type RequestOptions } from "./transport.js";
import { AgentClient } from "./resources/agent.js";
import { GraphClient } from "./resources/graph.js";
import type { AgentInfo, GraphInfo } from "./types.js";
import { RESOURCE } from "./resources/paths.js";

export class TessarClient {
  private readonly transport: Transport;
  constructor(options: TessarClientOptions) { this.transport = new Transport(options); }
  listAgents(options?: RequestOptions): Promise<readonly AgentInfo[]> { return this.transport.request(HTTP_METHOD.GET, [RESOURCE.AGENTS], options); }
  getAgent(id: string): AgentClient { return new AgentClient(this.transport, resourceId(id)); }
  listGraphs(options?: RequestOptions): Promise<readonly GraphInfo[]> { return this.transport.request(HTTP_METHOD.GET, [RESOURCE.GRAPHS], options); }
  getGraph(id: string): GraphClient { return new GraphClient(this.transport, resourceId(id)); }
}
