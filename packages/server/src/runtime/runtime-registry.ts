import { Agent, Controller, type Records } from "@beavory/core";
import { invalid, isDotSegment } from "./validation.js";
import type { GraphRegistration, BeavoryOptions, ServerEvals } from "../types.js";

const GRAPH_STORE_METHODS = ["create", "claim", "renew", "step", "finish", "get", "list", "steps", "agents", "delete", "close"] as const;
/** `describe` for HTTP descriptors and `stream` for runs. */
const GRAPH_METHODS = ["describe", "stream"] as const;

const EVAL_METHODS = {
  datasets: ["create", "get", "list", "update", "delete"],
  cases: ["create", "createFromRun", "get", "list", "update", "delete"],
  scorers: ["list"],
  experiments: ["start", "get", "list", "results", "answer", "continue", "cancel", "compare", "delete"],
  monitor: ["scores", "summary", "delete"],
  feedback: ["create"],
} as const satisfies { [Group in "datasets" | "cases" | "scorers" | "experiments" | "monitor" | "feedback"]: readonly (keyof ServerEvals[Group])[] };

export class RuntimeRegistry {
  readonly agents = new Map<string, Agent>();
  readonly controllers = new Map<string, Controller>();
  readonly agentControllers = new Map<string, string>();
  readonly records = new Map<string, Records>();
  readonly graphs = new Map<string, GraphRegistration>();
  readonly evals: ServerEvals | undefined;
  private readonly independentAgents: readonly Agent[];

  constructor(options: BeavoryOptions<any, any, any, any>) {
    const controllers = [...(options.controllers ?? [])];
    this.independentAgents = [...(options.agents ?? [])];
    for (const controller of controllers) {
      if (!(controller instanceof Controller) || isDotSegment(controller.agent.id) || this.controllers.has(controller.id) || this.agents.has(controller.agent.id))
        invalid("Duplicate or invalid Controller registration");
      this.controllers.set(controller.id, controller);
      this.agents.set(controller.agent.id, controller.agent);
      this.agentControllers.set(controller.agent.id, controller.id);
    }
    for (const agent of this.independentAgents) {
      if (!(agent instanceof Agent) || isDotSegment(agent.id) || this.agents.has(agent.id))
        invalid("Duplicate or invalid Agent registration");
      this.agents.set(agent.id, agent);
    }
    for (const registration of options.graphs ?? []) {
      const { graph, store } = registration ?? {};
      if (!graph || typeof graph.id !== "string" || !graph.id.trim() || isDotSegment(graph.id) || GRAPH_METHODS.some(method => typeof (graph as unknown as Record<string, unknown>)[method] !== "function") ||
        !store || GRAPH_STORE_METHODS.some(method => typeof store[method] !== "function") || this.graphs.has(graph.id))
        invalid("Duplicate or invalid graph registration");
      this.graphs.set(graph.id, { graph, store });
    }
    const { evals } = options;
    if (evals !== undefined) {
      if (!evals || !Array.isArray(evals.agents) || typeof evals.close !== "function" ||
        Object.entries(EVAL_METHODS).some(([group, methods]) => methods.some(method => typeof (evals as any)[group]?.[method] !== "function")))
        invalid("Invalid evals registration");
      for (const agent of evals.agents)
        if (this.agents.get(agent.id) !== agent) invalid(`Agent ${agent.id} of evals is not registered`);
    }
    this.evals = evals;
    if (!this.agents.size && !this.graphs.size) invalid("Register at least one Agent, Controller or graph");
  }

  async dispose(): Promise<void> {
    const results = await Promise.allSettled([
      ...[...this.controllers.values()].map(controller => controller.dispose()),
      ...this.independentAgents.map(agent => agent.shutdown()),
    ]);
    const errors = results.flatMap(value => value.status === "rejected" ? [value.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Runtime cleanup failed");
  }
}
