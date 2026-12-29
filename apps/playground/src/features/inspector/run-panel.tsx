import { useEffect, useState } from "react";
import type { StreamData, ThreadClient } from "@beavory/client";
import { BotIcon, WrenchIcon } from "lucide-react";
import { Task, TaskContent, TaskTrigger } from "@/components/ai-elements/task";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Json } from "@/features/chat/code";
import { ModelRequest, type ReadThread } from "@/features/inspector/model-request";
import { Choice } from "@/components/choice";
import { usePicked } from "@/hooks/use-store";
import { errorOf, isRunning, type Chat } from "@/lib/chat-store";
import { duration, time, tokens } from "@/lib/format";
import { readAll } from "@/lib/read-all";
import { whyClosed } from "@/lib/runs";
import { runTree, timeSpan, type Run, type Step } from "@/lib/run-tree";

export const FAILED: ReadonlySet<string> = new Set(["failed", "denied", "interrupted"]);

export async function readRuns(thread: ThreadClient): Promise<Run[]> {
  const [streams, turns, attempts, tools] = await Promise.all([
    readAll(options => thread.listStreams(options)), readAll(options => thread.listTurns(options)),
    readAll(options => thread.listModelAttempts(options)), readAll(options => thread.listToolExecutions(options)),
  ]);
  return runTree({ streams, turns, attempts, tools });
}

/** The trace of one run, the latest unless the user picked another. `shown` are the messages of the answer they asked about. */
export function RunPanel({ chat, agentId, stored, shown }: { chat: Chat; agentId: string; stored: boolean; shown: readonly string[] }) {
  const threadId = usePicked(chat, view => view.threadId), running = usePicked(chat, view => isRunning(view.state)), streamId = usePicked(chat, view => view.state?.streamId ?? null);
  const [runs, setRuns] = useState<readonly Run[] | null>(null), [problem, setProblem] = useState(""), [picked, setPicked] = useState<string | null>(null);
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
  if (!stored) return <p className="text-sm text-muted-foreground">Runs of this agent are not stored. Register it through a Controller to keep them.</p>;
  if (problem) return <p role="alert" className="text-sm text-destructive">{problem}</p>;
  if (!runs?.length) return <p className="text-sm text-muted-foreground">{running ? "Running" : "Run the agent to see each turn, model call and tool call here, with its time and tokens."}</p>;
  const run = runs.find(({ stream }) => stream.id === picked) ?? runs.find(({ stream }) => stream.outputMessageIds.some(id => shown.includes(id))) ?? runs[0]!;
  return (
    <div className="flex flex-col gap-3">
      {runs.length > 1 && (
        <Choice label="Run" className="w-full" value={run.stream.id} onChange={setPicked}
          options={runs.map(({ stream }, index) => [stream.id, `Run ${runs.length - index}, ${time(stream.startedAt)}, ${stream.status}`])} />
      )}
      <RunView key={run.stream.id} run={run} agentId={agentId} thread={read => read(chat.session!.thread.get(run.stream.threadId))} />
    </div>
  );
}

interface Source { agentId: string; thread: ReadThread }

export function RunView({ run: { stream, turns }, ...source }: { run: Run } & Source) {
  const { inputTokens, outputTokens } = stream.directUsage.metrics;
  const totals = [["Time", duration(stream.durationMs)], ["Tokens in", tokens(inputTokens.knownTotal)], ["Tokens out", tokens(outputTokens.knownTotal)]] as const;
  return (
    <div className="flex min-w-0 flex-col gap-3 text-sm">
      <dl className="grid grid-cols-4 gap-2 rounded-md border p-3 text-xs">
        <div><dt className="text-muted-foreground">Status</dt><dd className={FAILED.has(stream.status) ? "mt-1 text-destructive" : "mt-1"}>{stream.status}</dd></div>
        {totals.map(([label, value]) => <div key={label}><dt className="text-muted-foreground">{label}</dt><dd className="mt-1 tabular-nums">{value || "–"}</dd></div>)}
      </dl>
      {stream.error && <Problem {...stream.error} />}
      {stream.status === "cancelled" && <p className="text-muted-foreground">{whyClosed(stream.reason)}</p>}
      {stream.status === "stopped" && stream.reason && <p className="text-muted-foreground">The agent stopped: {stream.reason}</p>}
      {turns.map(({ turn, steps }) => (
        <Task key={turn.id}>
          <TaskTrigger title={`Turn ${turn.index + 1}`} />
          <TaskContent>{steps.map(step => <StepView key={step.record.id} step={step} stream={stream} {...source} />)}</TaskContent>
        </Task>
      ))}
    </div>
  );
}

function StepView({ step, stream, ...source }: { step: Step; stream: StreamData } & Source) {
  const { record, children } = step, failed = FAILED.has(record.status), span = timeSpan(stream, record);
  const Icon = step.kind === "model" ? BotIcon : WrenchIcon;
  return (
    <>
      <Collapsible>
        <CollapsibleTrigger className="flex w-full min-w-0 flex-col gap-1 rounded-md px-1.5 py-1.5 text-left text-xs outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 data-panel-open:bg-muted">
          <span className="flex w-full items-center gap-2">
            <Icon className={failed ? "size-3.5 shrink-0 text-destructive" : "size-3.5 shrink-0 text-muted-foreground"} />
            <span className="min-w-0 flex-1 truncate font-mono">{step.kind === "model" ? step.record.modelId : step.record.toolName}</span>
            <span className={failed ? "text-destructive" : "text-muted-foreground tabular-nums"}>{record.status === "succeeded" ? duration(record.durationMs) : record.status}</span>
          </span>
          {span && <span aria-hidden className="relative h-1 w-full rounded-full bg-border"><span className={"absolute inset-y-0 min-w-0.5 rounded-full " + (failed ? "bg-destructive" : "bg-muted-foreground")} style={{ left: span.left + "%", width: span.width + "%" }} /></span>}
        </CollapsibleTrigger>
        <CollapsibleContent className="flex min-w-0 flex-col gap-2 p-1.5 text-xs">
          {record.error && <Problem {...record.error} />}
          {step.kind === "model" ? <><ModelDetails record={step.record} /><ModelRequest call={step.record} {...source} /></> : <>
            <Json title="Input" value={step.record.arguments} />
            {(step.record.output ?? step.record.result) !== null && <Json title="Output" value={step.record.output ?? step.record.result!.content} />}
          </>}
        </CollapsibleContent>
      </Collapsible>
      {children.length > 0 && <div className="ml-3 flex flex-col border-l pl-1.5">{children.map(child => <StepView key={child.record.id} step={child} stream={stream} {...source} />)}</div>}
    </>
  );
}

function ModelDetails({ record }: { record: Extract<Step, { kind: "model" }>["record"] }) {
  const { usage } = record;
  const rows = [
    ["Time", duration(record.durationMs)], ["To first output", duration(record.timeToFirstOutputMs)],
    ["Tokens in", tokens(usage.inputTokens)], ["From cache", tokens(usage.cacheReadInputTokens)],
    ["Tokens out", tokens(usage.outputTokens)], ["For reasoning", tokens(usage.reasoningOutputTokens)], ["Ended with", record.finishReason],
  ].filter(([, value]) => value);
  return <dl className="grid grid-cols-[1fr_auto] gap-1">{rows.map(([label, value]) => <div key={label} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="tabular-nums">{value}</dd></div>)}</dl>;
}

function Problem({ code, message }: { code: string; message: string }) {
  return <p className="wrap-anywhere text-destructive"><code>{code}</code> {message}</p>;
}
