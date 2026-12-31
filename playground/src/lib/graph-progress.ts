import type { GraphAgentData, GraphRunData, GraphStepData, GraphStreamEvent, JsonObject } from "@beavory/client";
import { CUT_OFF, graphStatusOf } from "./runs";

export type NodeStatus = "running" | "done" | "waiting" | "failed";
export interface NodeProgress { status: NodeStatus; updates: readonly { step: number; update: JsonObject }[] }
/** What a run has done, for the drawing: read from storage, or followed event by event. */
export interface GraphProgress {
  /** As people read it, "cut off" included; "" before a run. */
  status: string;
  nodes: ReadonlyMap<string, NodeProgress>;
  /** After each step that ended. */
  states: ReadonlyMap<number, JsonObject>;
  /** What the agents of its nodes did, in the order they started. */
  agents: readonly GraphAgentData[];
  run: Pick<GraphRunData, "reason" | "error" | "interrupts" | "state">;
}

export const NO_RUN: GraphProgress = { status: "", nodes: new Map(), states: new Map(), agents: [], run: { reason: null, error: null, interrupts: [], state: null } };

/** `failedNode`: what this page saw fail. The server does not say which node it was. */
export function storedProgress(run: GraphRunData, steps: readonly GraphStepData[], agents: readonly GraphAgentData[] = [], failedNode?: string): GraphProgress {
  let nodes: GraphProgress["nodes"] = new Map();
  for (const { index, nodes: ran, updates } of steps) for (const node of ran) nodes = withUpdate(nodes, node, index, updates[node]);
  const status = graphStatusOf(run), next = steps.length ? Math.max(...steps.map(({ index }) => index)) + 1 : 0;
  // A step waits only after its other nodes ended well; storage has their updates once the step ends.
  if (status === "suspended") nodes = withStatus(nodes, agents.filter(({ step }) => step === next).map(({ node }) => node), "done");
  if (failedNode !== undefined && status === "failed") nodes = withStatus(nodes, [failedNode], "failed");
  return finished({ status, nodes, agents, states: new Map(steps.map(({ index, state }) => [index, state])), run });
}

export function followed(progress: GraphProgress, event: GraphStreamEvent): GraphProgress {
  switch (event.type) {
    case "graph.started": return { ...progress, status: "running", run: { ...progress.run, reason: null, error: null, interrupts: [] } };
    case "step.start": return { ...progress, nodes: withStatus(progress.nodes, event.nodes, "running") };
    case "node.agent": return { ...progress, agents: withAgent(progress.agents, event) };
    case "node.end": return { ...progress, nodes: withUpdate(progress.nodes, event.node, event.step, event.update) };
    case "step.end": return { ...progress, states: new Map([...progress.states, [event.step, event.state as JsonObject]]), run: { ...progress.run, state: event.state as JsonObject } };
    case "graph.suspended":
    case "graph.end": {
      const { status, reason, error, interrupts, state } = event.outcome;
      return finished({ ...progress, status, run: { reason, error, interrupts, state: state as JsonObject } });
    }
    default: return progress;
  }
}

/** Marks who asks, and who failed when only one node was still at work; nobody runs once the run does not. */
function finished({ status, nodes, states, agents, run }: GraphProgress): GraphProgress {
  const next = new Map(nodes), unfinished = status === "running" ? [] : [...nodes].filter(([, node]) => node.status === "running");
  for (const [name, node] of unfinished) {
    if (status === "failed" && unfinished.length === 1) next.set(name, { ...node, status: "failed" });
    else if (node.updates.length) next.set(name, { ...node, status: "done" });
    else next.delete(name);
  }
  // A run that was continued keeps its old questions in storage until its next step.
  return { status, run, states, agents, nodes: status === "suspended" ? withStatus(next, run.interrupts.map(({ node }) => node), "waiting") : next };
}
function withStatus(nodes: GraphProgress["nodes"], names: readonly string[], status: NodeStatus): Map<string, NodeProgress> {
  return new Map([...nodes, ...names.map(name => [name, { updates: nodes.get(name)?.updates ?? [], status }] as const)]);
}
function withUpdate(nodes: GraphProgress["nodes"], name: string, step: number, update: JsonObject | undefined): Map<string, NodeProgress> {
  // A step that is read again replaces what it said before.
  const before = (nodes.get(name)?.updates ?? []).filter(entry => entry.step !== step);
  return new Map([...nodes, [name, { status: "done", updates: update ? [...before, { step, update }] : before }]]);
}

/** An event has only what changed: each record whole, and the new messages. */
function withAgent(agents: GraphProgress["agents"], { step, node, agent }: Extract<GraphStreamEvent, { type: "node.agent" }>): GraphProgress["agents"] {
  const { streamId: id, agentId, stored, request, records, messages } = agent, old = agents.find(run => run.id === id), first = records.find(({ kind }) => kind === "streams");
  if (!old && first?.kind !== "streams") return agents;
  const run: GraphAgentData = old ? { ...old } : { graphId: "", runId: "", step, node, id, agentId, stored, request: request ?? null, stream: (first as { data: GraphAgentData["stream"] }).data, turns: [], modelAttempts: [], toolExecutions: [], messages: [] };
  for (const entry of records) switch (entry.kind) {
    case "streams": run.stream = entry.data; break;
    case "turns": run.turns = put(run.turns, entry.data); break;
    case "model_attempts": run.modelAttempts = put(run.modelAttempts, entry.data); break;
    case "tool_executions": run.toolExecutions = put(run.toolExecutions, entry.data); break;
  }
  run.messages = messages.reduce(put, run.messages ?? []);
  return old ? agents.map(before => before === old ? run : before) : [...agents, run];
}
const put = <T extends { id: string }>(items: readonly T[], item: T): T[] => items.some(({ id }) => id === item.id) ? items.map(old => old.id === item.id ? item : old) : [...items, item];

export const failedNodeOf = ({ nodes }: GraphProgress): string | undefined => [...nodes].find(([, node]) => node.status === "failed")?.[0];
export const canContinue = ({ status }: GraphProgress): boolean => status === CUT_OFF || status === "failed";
