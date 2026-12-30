import type { GraphAgentData, ModelAttemptData, SnapshotData, StreamData, ToolExecutionData, TurnData } from "@beavory/client";

export type Step = { children: Step[] } & ({ kind: "model"; record: ModelAttemptData } | { kind: "tool"; record: ToolExecutionData });
type Message = SnapshotData["state"]["messages"][number];
export interface Run { stream: StreamData; messages: ReadonlyMap<string, Message>; turns: { turn: TurnData; steps: Step[] }[]; graph?: InGraph }
/** Of an agent that a graph node ran. `stored`: the agent keeps its own runs, so the graph has only this link. */
export type InGraph = Pick<GraphAgentData, "request" | "stored">;
export interface RunData {
  streams: readonly StreamData[];
  turns: readonly TurnData[];
  attempts: readonly ModelAttemptData[];
  tools: readonly ToolExecutionData[];
  /** Of the whole chat. */
  messages?: readonly Message[];
}

/** The latest run first; inside a run, everything in the order it started. */
export function runTree({ streams, turns, attempts, tools, messages = [] }: RunData): Run[] {
  const byId = new Map(messages.map(message => [message.id, message]));
  const steps: Step[] = [
    ...attempts.map(record => ({ kind: "model" as const, record, children: [] })),
    ...tools.map(record => ({ kind: "tool" as const, record, children: [] })),
  ].sort((a, b) => started(a) - started(b));
  const parents = new Map(steps.flatMap(step => step.kind === "tool" ? [[step.record.id, step] as const] : []));
  const top: Step[] = [];
  for (const step of steps) {
    const { parentToolExecutionId: parent } = step.record;
    // A parent that was not read must not hide its child.
    ((parent !== null && parents.get(parent)?.children) || top).push(step);
  }
  return streams.toSorted((a, b) => b.startedAt.localeCompare(a.startedAt)).map(stream => ({
    stream, messages: byId,
    turns: turns.filter(turn => turn.streamId === stream.id).sort((a, b) => a.index - b.index)
      .map(turn => ({ turn, steps: top.filter(step => step.record.turnId === turn.id) })),
  }));
}

/** The run of an agent in a graph node. */
export function graphAgentRun({ stream, turns, modelAttempts, toolExecutions, messages, request, stored }: GraphAgentData): Run {
  return { ...runTree({ streams: [stream], turns, attempts: modelAttempts, tools: toolExecutions, messages: messages ?? [] })[0]!, graph: { request, stored } };
}

/** A step that has not started comes last. */
function started({ record }: Step): number { return record.startedAt ? Date.parse(record.startedAt) : Number.MAX_SAFE_INTEGER; }

/** Where a step lies in its run, in percent; `null` when there is nothing to draw. */
export function timeSpan(run: { startedAt: string | null; durationMs: number | null }, step: { startedAt: string | null; durationMs: number | null }): { left: number; width: number } | null {
  if (!run.startedAt || !run.durationMs || !step.startedAt || step.durationMs === null) return null;
  const left = Math.min(Math.max((Date.parse(step.startedAt) - Date.parse(run.startedAt)) / run.durationMs * 100, 0), 100);
  return { left, width: Math.min(step.durationMs / run.durationMs * 100, 100 - left) };
}
