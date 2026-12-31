import type { ModelAttemptData, SnapshotData, StreamData } from "@beavory/client";
import type { Row } from "./run-list";
import { textOf, textsOf, type RunTexts } from "./run-texts";

type AgentRun = Pick<StreamData, "triggerMessageId" | "outputMessageIds" | "output" | "startedAt" | "durationMs" | "directUsage">;
/** All runs of a chat together, also those the list has not read yet. */
export interface ChatTotals { runs: number; durationMs: number; tokens: number; texts: RunTexts }

/** One row for each chat, its latest run in the list. */
export function chatRows(rows: readonly Row[]): Row[] {
  const chats = new Map<string, Row>();
  // Two agents can answer in one chat.
  for (const row of rows) if (!("runId" in row.run)) { const { threadId } = row.run; if (!chats.has(threadId)) chats.set(threadId, { ...row, key: threadId, durationMs: null, tokens: null, runs: null }); }
  return [...chats.values()];
}

/** The first question and the latest answer, with what all runs took. */
export function chatTotals(streams: readonly AgentRun[], messages: SnapshotData["state"]["messages"]): ChatTotals {
  const last = streams.toSorted((a, b) => a.startedAt.localeCompare(b.startedAt)).at(-1), sum = (of: (run: AgentRun) => number | null) => streams.reduce((all, run) => all + (of(run) ?? 0), 0);
  return {
    runs: streams.length, durationMs: sum(run => run.durationMs), tokens: sum(run => run.directUsage.metrics.totalTokens.knownTotal),
    texts: { input: textOf(messages.find(({ role }) => role === "user")), output: last ? textsOf(last, messages).output : "" },
  };
}

export interface ChatCalls { attempts: readonly ModelAttemptData[]; messages: SnapshotData["state"]["messages"] }
/** One row for each model call of the runs in the list, the newest first, with what was asked and what it answered. */
export function callRows(rows: readonly Row[], chats: ReadonlyMap<string, ChatCalls>): { row: Row; texts: RunTexts }[] {
  return rows.flatMap(({ run }) => {
    const chat = "runId" in run ? undefined : chats.get(run.threadId);
    if (!chat || "runId" in run) return [];
    return chat.attempts.filter(({ streamId }) => streamId === run.id).map(call => ({
      row: { key: call.id, owner: call.modelId, status: call.status, startedAt: call.startedAt, durationMs: call.durationMs, tokens: call.usage.totalTokens, run },
      texts: { input: textOf(chat.messages.find(({ id }) => id === run.triggerMessageId)), output: answerOf(chat.messages.find(({ id }) => id === call.responseMessageId)) },
    }));
  }).sort((a, b) => b.row.startedAt.localeCompare(a.row.startedAt));
}
const answerOf = (message: ChatCalls["messages"][number] | undefined): string => textOf(message) || (message?.content.flatMap(part => part.type === "tool-call" ? [`Calls ${part.toolName}`] : []).join(", ") ?? "");
