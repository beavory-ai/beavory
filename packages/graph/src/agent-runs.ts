import type { JsonObject, MessageData, ModelAttemptRecord, StreamRecord, ToolExecutionRecord, TurnRecord } from "@beavory/core";
import type { AgentRunEntry, AgentRunRequest } from "./events.js";

/** Core looks for a recorder here on the signal an Agent is called with. */
const RECORDER = Symbol.for("beavory.agentRecorder");
/** A larger run is kept without its messages and tool data, because a store may refuse a row this large and a trace must not fail the run. */
const MAX_AGENT_RUN_CHARS = 4_000_000;

type RecordOf<K extends string, T> = { kind: K; id: string; threadId: string; data: T };
/** What a step of an Agent execution changed: new or changed records, each whole, and new messages. */
export interface AgentRunUpdate {
  streamId: string;
  agentId: string;
  stored: boolean;
  request?: AgentRunRequest;
  records: (RecordOf<"streams", StreamRecord> | RecordOf<"turns", TurnRecord> | RecordOf<"model_attempts", ModelAttemptRecord> | RecordOf<"tool_executions", ToolExecutionRecord>)[];
  messages: MessageData[];
}

/** A signal of one node's own: an Agent called with it hands its steps to `record`. */
export function recordedSignal(signal: AbortSignal, record: (update: AgentRunUpdate) => void): AbortSignal {
  return Object.defineProperty(AbortSignal.any([signal]), RECORDER, { value: record });
}

const put = <T extends { id: string }>(items: readonly T[], item: T): T[] =>
  items.some(({ id }) => id === item.id) ? items.map((old) => old.id === item.id ? item : old) : [...items, item];

/** The Agent run after `update`; without a run, the one that `update` starts. */
export function applyAgentUpdate(run: AgentRunEntry | undefined, step: number, node: string, update: AgentRunUpdate): AgentRunEntry | undefined {
  const { agentId, stored, request, records, messages } = update;
  const first = records.find((entry) => entry.kind === "streams");
  let next = run ?? (first && { step, node, id: update.streamId, agentId, stored, request: request ?? null, stream: first.data, turns: [], modelAttempts: [], toolExecutions: [], messages: [] });
  if (!next) return undefined;
  for (const entry of records) next = entry.kind === "streams" ? { ...next, stream: entry.data }
    : entry.kind === "turns" ? { ...next, turns: put(next.turns, entry.data) }
      : entry.kind === "model_attempts" ? { ...next, modelAttempts: put(next.modelAttempts, entry.data) }
        : { ...next, toolExecutions: put(next.toolExecutions, entry.data) };
  for (const message of messages) next = { ...next, messages: put(next.messages!, message) };
  return next;
}

/** The run as it is stored. */
export function storedAgentRun(run: AgentRunEntry): AgentRunEntry {
  if (JSON.stringify(run).length <= MAX_AGENT_RUN_CHARS) return run;
  return {
    ...run, request: null, messages: null, stream: { ...run.stream, output: null },
    toolExecutions: run.toolExecutions.map(({ response: _response, ...tool }) => ({ ...tool, arguments: {} as JsonObject, result: null, output: null })),
  };
}
