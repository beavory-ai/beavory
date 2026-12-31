import type { GraphInterruptData, GraphRunData, JsonObject, ModelAttemptData, ToolExecutionData } from "@beavory/client";
import type { GraphProgress, NodeStatus } from "./graph-progress";
import { graphAgentRun, type Run, type Step } from "./run-tree";
import { textOf } from "./run-texts";

export type Kind = "chat" | "agent" | "graph" | "node" | "model" | "tool";
export type Source =
  /** Its runs, the oldest first. */
  | { kind: "chat"; runs: readonly Run[] }
  | { kind: "agent"; run: Run }
  | { kind: "model"; run: Run; record: ModelAttemptData }
  | { kind: "tool"; record: ToolExecutionData }
  | { kind: "graph"; progress: GraphProgress; run: GraphRunData | undefined }
  /** `before` is the state it was given, `update` what it returned. */
  | { kind: "node"; before: JsonObject | null; update: JsonObject | null; asked: GraphInterruptData | null; failure: GraphProgress["run"]["error"] };
export interface TraceItem { id: string; name: string; status: string; startedAt: string | null; durationMs: number | null; tokens: number | null; source: Source; children: TraceItem[] }

export function agentTrace(run: Run): TraceItem {
  const { stream } = run;
  const item = ({ children, ...step }: Step): TraceItem => ({
    id: step.record.id, name: step.kind === "model" ? step.record.modelId : step.record.toolName, status: step.record.status, startedAt: step.record.startedAt, durationMs: step.record.durationMs,
    tokens: step.kind === "model" ? step.record.usage.totalTokens : null, children: children.map(item),
    source: step.kind === "model" ? { kind: "model", run, record: step.record } : { kind: "tool", record: step.record },
  });
  return {
    id: stream.id, name: stream.agentId, status: stream.status, startedAt: stream.startedAt, durationMs: stream.durationMs, tokens: stream.directUsage.metrics.totalTokens.knownTotal,
    source: { kind: "agent", run }, children: run.turns.flatMap(({ steps }) => steps.map(item)),
  };
}

export const CHAT = "chat";
/** All runs of a chat in the order they were asked, each by its question. `runs` has the latest first. */
export function chatTrace(latestFirst: readonly Run[]): TraceItem {
  const runs = latestFirst.toReversed(), total = (values: readonly (number | null)[]) => values.every(value => value === null) ? null : values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const children = runs.map(run => { const item = agentTrace(run); return { ...item, name: textOf(run.messages.get(run.stream.triggerMessageId ?? "")) || item.name }; });
  return {
    id: CHAT, name: "Whole thread", status: children.at(-1)?.status ?? "", startedAt: children[0]?.startedAt ?? null, children, source: { kind: "chat", runs },
    durationMs: total(children.map(({ durationMs }) => durationMs)), tokens: total(children.map(({ tokens }) => tokens)),
  };
}

/** The nodes in the order of their steps, each with the agents it ran; a node that ran again is there again. */
export function graphTrace(graphId: string, progress: GraphProgress, run?: GraphRunData): TraceItem {
  const { nodes, states, agents } = progress, input = run?.input as JsonObject | undefined;
  const last = Math.max(-1, ...states.keys());
  const node = (name: string, step: number, status: NodeStatus | "", update: JsonObject | null): TraceItem & { step: number } => ({
    step, id: `${step}:${name}`, name, status, startedAt: null, durationMs: null, tokens: null, children: agents.filter(agent => agent.step === step && agent.node === name).map(agent => agentTrace(graphAgentRun(agent))),
    source: {
      kind: "node", before: states.get(step - 1) ?? (step === 0 ? input ?? null : null), update, asked: status === "waiting" ? progress.run.interrupts.find(({ node }) => node === name) ?? null : null,
      failure: status === "failed" ? progress.run.error : null,
    },
  });
  const known = [...nodes].flatMap(([name, { status, updates }]) => [
    ...updates.map(({ step, update }) => node(name, step, "done", update)),
    // At work, or stuck, in the step after the last one that ended.
    ...(status === "done" ? [] : [node(name, last + 1, status, null)]),
  ]), has = (step: number, name: string) => known.some(item => item.step === step && item.name === name);
  // A step that did not finish: what its agents did is known, and how its nodes ended only when it waits for a person.
  const unfinished = new Map(agents.filter(({ step, node }) => !has(step, node)).map(agent => [`${agent.step}:${agent.node}`, agent]));
  const children = [...known, ...[...unfinished.values()].map(agent => node(agent.node, agent.step, progress.status === "suspended" ? "done" : "", null))].sort((a, b) => a.step - b.step);
  return {
    id: "graph", name: graphId, status: progress.status, startedAt: run?.createdAt ?? null, tokens: null, children,
    durationMs: run && (progress.status === "completed" || progress.status === "failed" || progress.status === "cancelled" || progress.status === "stopped") ? Date.parse(run.updatedAt) - Date.parse(run.createdAt) : null,
    source: { kind: "graph", progress, run },
  };
}

export function findItem(root: TraceItem, wanted: (item: TraceItem) => boolean): TraceItem | undefined {
  if (wanted(root)) return root;
  for (const child of root.children) { const found = findItem(child, wanted); if (found) return found; }
  return undefined;
}

/** The models that were called, each once. */
export const modelsOf = (item: TraceItem): string[] => [...new Set([...(item.source.kind === "model" ? [item.source.record.modelId] : []), ...item.children.flatMap(modelsOf)])];
/** Only the calls of a model, in their runs. */
export function onlyModel(item: TraceItem, modelId: string): TraceItem {
  const keep = (item: TraceItem): TraceItem[] => {
    const children = item.children.flatMap(keep);
    if (item.source.kind === "model") return item.source.record.modelId === modelId ? [{ ...item, children }] : children;
    return item.source.kind === "tool" ? children : children.length ? [{ ...item, children }] : [];
  };
  return { ...item, children: item.children.flatMap(keep) };
}

/** From the top down to a step, with both; empty when it is not there. */
export function pathTo(item: TraceItem, id: string): TraceItem[] {
  if (item.id === id) return [item];
  const below = item.children.map(child => pathTo(child, id)).find(path => path.length > 0);
  return below ? [item, ...below] : [];
}
