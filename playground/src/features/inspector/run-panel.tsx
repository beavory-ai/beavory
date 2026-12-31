import { useEffect, useState } from "react";
import type { ThreadClient } from "@beavory/client";
import { ActivityIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Choice } from "@/components/choice";
import { TraceView } from "@/features/inspector/trace-view";
import { usePicked } from "@/hooks/use-store";
import { errorOf, isRunning, type Chat } from "@/lib/chat-store";
import { time } from "@/lib/format";
import { readAll } from "@/lib/read-all";
import { runTree, type Run } from "@/lib/run-tree";
import { agentTrace } from "@/lib/trace-tree";

export async function readRuns(thread: ThreadClient): Promise<Run[]> {
  const [streams, turns, attempts, tools, { state: { messages } }] = await Promise.all([
    readAll(options => thread.listStreams(options)), readAll(options => thread.listTurns(options)),
    readAll(options => thread.listModelAttempts(options)), readAll(options => thread.listToolExecutions(options)), thread.snapshot(),
  ]);
  return runTree({ streams, turns, attempts, tools, messages });
}

/** The trace of one run, the latest unless the user picked another. `shown` are the messages of the answer they asked about. */
export function RunPanel({ chat, stored, shown }: { chat: Chat; stored: boolean; shown: readonly string[] }) {
  const threadId = usePicked(chat, view => view.threadId), running = usePicked(chat, view => isRunning(view.state)), streamId = usePicked(chat, view => view.state?.streamId ?? null);
  const [runs, setRuns] = useState<readonly Run[] | null>(null), [problem, setProblem] = useState(""), [picked, setPicked] = useState<string | null>(null), [step, setStep] = useState<string | null>(null);
  // Read again when a message or a tool changes, not for each word of an answer.
  // shortcut: reads every run of the chat, until runs can be listed newest first
  const moment = usePicked(chat, ({ state }) => state && [state.streamId, state.status, state.messages.length, ...state.tools.map(tool => tool.status)].join(":"));
  useEffect(() => {
    const session = chat.session;
    if (!session || !threadId || !moment) return;
    let current = true;
    readRuns(session.thread.get(threadId)).then(read => {
      if (current) { setRuns(read); setProblem(""); }
    }, error => { if (current) setProblem(errorOf(error).message); });
    return () => { current = false; };
  }, [chat, threadId, moment]);
  useEffect(() => setPicked(null), [shown, streamId]);
  if (!stored) return <EmptyState icon={ActivityIcon} title="Runs of this agent are not stored">Register it through a Controller to keep them.</EmptyState>;
  if (problem) return <p role="alert" className="p-3 text-sm text-destructive">{problem}</p>;
  if (!runs?.length) return <EmptyState icon={ActivityIcon} title={running ? "Running" : "No runs yet"}>{!running && "Each turn, model call and tool call shows here, with its time and tokens."}</EmptyState>;
  const run = runs.find(({ stream }) => stream.id === picked) ?? runs.find(({ stream }) => stream.outputMessageIds.some(id => shown.includes(id))) ?? runs[0]!;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {runs.length > 1 && (
        <div className="border-b p-2"><Choice label="Run" className="w-full" value={run.stream.id} onChange={setPicked}
          options={runs.map(({ stream }, index) => [stream.id, `Run ${runs.length - index}, ${time(stream.startedAt)}, ${stream.status}`])} /></div>
      )}
      <div className="min-h-0 flex-1"><TraceView root={agentTrace(run)} picked={step} onPick={setStep} thread={read => read(chat.session!.thread.get(run.stream.threadId))} /></div>
    </div>
  );
}
