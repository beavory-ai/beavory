import type { ModelAttemptData, StreamData, ToolExecutionData, TurnData } from "@beavory/client";

export type Step = { children: Step[] } & ({ kind: "model"; record: ModelAttemptData } | { kind: "tool"; record: ToolExecutionData });
export interface Run { stream: StreamData; turns: { turn: TurnData; steps: Step[] }[] }
export interface RunData {
  streams: readonly StreamData[];
  turns: readonly TurnData[];
  attempts: readonly ModelAttemptData[];
  tools: readonly ToolExecutionData[];
}

/** The latest run first; inside a run, everything in the order it started. */
export function runTree({ streams, turns, attempts, tools }: RunData): Run[] {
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
    stream,
    turns: turns.filter(turn => turn.streamId === stream.id).sort((a, b) => a.index - b.index)
      .map(turn => ({ turn, steps: top.filter(step => step.record.turnId === turn.id) })),
  }));
}

/** A step that has not started comes last. */
function started({ record }: Step): number { return record.startedAt ? Date.parse(record.startedAt) : Number.MAX_SAFE_INTEGER; }

/** Where a step lies in its run, in percent; `null` when there is nothing to draw. */
export function timeSpan(run: Pick<StreamData, "startedAt" | "durationMs">, step: { startedAt: string | null; durationMs: number | null }): { left: number; width: number } | null {
  if (!run.durationMs || !step.startedAt || step.durationMs === null) return null;
  const left = Math.min(Math.max((Date.parse(step.startedAt) - Date.parse(run.startedAt)) / run.durationMs * 100, 0), 100);
  return { left, width: Math.min(step.durationMs / run.durationMs * 100, 100 - left) };
}
