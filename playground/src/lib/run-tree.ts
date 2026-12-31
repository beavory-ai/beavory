import type { GraphAgentData, ModelAttemptData, SnapshotData, StreamData, ToolExecutionData, TurnData } from "@beavory/client";

export type Step = { children: Step[] } & ({ kind: "model"; record: ModelAttemptData } | { kind: "tool"; record: ToolExecutionData });
type Message = SnapshotData["state"]["messages"][number];
export interface Run { stream: StreamData; messages: ReadonlyMap<string, Message>; /** Of the call that wrote a message, by the id of the message; of the whole chat, as the messages are. */ usage: ReadonlyMap<string, Usage>; /** When a message came, by its id. It has no time of its own: a question has that of its run, an answer the end of its call. */ times: ReadonlyMap<string, string>; turns: { turn: TurnData; steps: Step[] }[]; graph?: InGraph }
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
  const usage = new Map(attempts.flatMap(({ responseMessageId: id, usage }) => id === null ? [] : [[id, usage] as const]));
  const toolEnds = new Map(tools.map(({ toolCallId, endedAt }) => [toolCallId, endedAt]));
  const times = new Map([
    ...streams.map(({ triggerMessageId, startedAt }) => [triggerMessageId, startedAt] as const),
    ...attempts.map(({ responseMessageId, endedAt }) => [responseMessageId, endedAt] as const),
    ...messages.map(({ id, toolCallId }) => [toolCallId === undefined ? null : id, toolEnds.get(toolCallId ?? "")] as const),
  ].flatMap(([id, at]) => id && at ? [[id, at] as const] : []));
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
    stream, messages: byId, usage, times,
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

export type Usage = ModelAttemptData["usage"];
/** Every model call of a run, also those that a tool made. */
export function callsOf({ turns }: Run): ModelAttemptData[] {
  const calls = (steps: readonly Step[]): ModelAttemptData[] => steps.flatMap(step => [...(step.kind === "model" ? [step.record] : []), ...calls(step.children)]);
  return turns.flatMap(({ steps }) => calls(steps));
}
/** The question of a run and all that came of it. */
export const messagesOf = ({ stream, messages }: Run): Message[] => [stream.triggerMessageId, ...stream.outputMessageIds].flatMap(id => messages.get(id ?? "") ?? []);
/** What the answer took without its thoughts, which providers count as part of the output. */
export function answerTokens({ outputTokens, reasoningOutputTokens }: Usage): number | null {
  return outputTokens === null || reasoningOutputTokens === null || reasoningOutputTokens > outputTokens ? null : outputTokens - reasoningOutputTokens;
}
