import { useEffect, useState } from "react";
import type { ThreadClient } from "@beavory/client";
import { ActivityIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { TraceView } from "@/features/inspector/trace-view";
import { usePicked } from "@/hooks/use-store";
import { errorOf, isRunning, type Chat } from "@/lib/chat-store";
import { titleOf } from "@/features/threads/chat-list";
import { readAll } from "@/lib/read-all";
import { runTree, type Run } from "@/lib/run-tree";
import { chatTrace } from "@/lib/trace-tree";

export async function readRuns(thread: ThreadClient): Promise<{ name: string; runs: Run[] }> {
  const [streams, turns, attempts, tools, { state: { messages, metadata } }] = await Promise.all([
    readAll(options => thread.listStreams(options)), readAll(options => thread.listTurns(options)),
    readAll(options => thread.listModelAttempts(options)), readAll(options => thread.listToolExecutions(options)), thread.snapshot(),
  ]);
  return { name: titleOf({ id: thread.id, metadata }), runs: runTree({ streams, turns, attempts, tools, messages }) };
}

/** The trace of the chat, at its latest run unless the user picked another step. `shown` are the messages of the answer they asked about, `visible` whether the trace can be seen. */
export function RunPanel({ chat, stored, shown, visible }: { chat: Chat; stored: boolean; shown: readonly string[]; visible: boolean }) {
  const threadId = usePicked(chat, view => view.threadId), running = usePicked(chat, view => isRunning(view.state)), streamId = usePicked(chat, view => view.state?.streamId ?? null);
  const [value, setValue] = useState<{ name: string; runs: Run[] } | null>(null), [problem, setProblem] = useState(""), [step, setStep] = useState<string | null>(null);
  // Read again when a message or a tool changes, not for each word of an answer.
  // shortcut: reads every run of the chat, until runs can be listed newest first
  const moment = usePicked(chat, ({ state }) => state && [state.streamId, state.status, state.messages.length, ...state.tools.map(tool => tool.status)].join(":"));
  useEffect(() => {
    const session = chat.session;
    if (!session || !threadId || !moment) return;
    let current = true;
    readRuns(session.thread.get(threadId)).then(read => {
      if (current) { setValue(read); setProblem(""); }
    }, error => { if (current) setProblem(errorOf(error).message); });
    return () => { current = false; };
  }, [chat, threadId, moment]);
  useEffect(() => setStep(null), [shown, streamId]);
  if (!stored) return <EmptyState icon={ActivityIcon} title="Runs of this agent are not stored">Register it through a Controller to keep them.</EmptyState>;
  if (problem) return <p role="alert" className="p-3 text-sm text-destructive">{problem}</p>;
  if (!value?.runs.length) return <EmptyState icon={ActivityIcon} title={running ? "Running" : "No runs yet"}>{!running && "Each turn, model call and tool call shows here, with its time and tokens."}</EmptyState>;
  const { name, runs } = value, run = runs.find(({ stream }) => stream.outputMessageIds.some(id => shown.includes(id))) ?? runs[0]!;
  return <TraceView root={chatTrace(runs, name)} picked={step ?? run.stream.id} onPick={setStep} turn={visible ? 0 : null} thread={read => read(chat.session!.thread.get(run.stream.threadId))} />;
}
