import { useEffect, useState } from "react";
import type { ExecutionListOptions, Page } from "@beavory/client";
import { BotIcon, WrenchIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceTitle } from "@/components/ui/trace";
import { Json } from "@/features/chat/code";
import { usePicked } from "@/hooks/use-store";
import { errorOf, isRunning, type Chat } from "@/lib/chat-store";
import { duration, time, tokens } from "@/lib/format";
import { runTree, type Run, type Step } from "@/lib/run-tree";

const RECORDS_PER_PAGE = 100;
const FAILED: ReadonlySet<string> = new Set(["failed", "denied", "interrupted"]);

/** `shown` are the messages of the answer the user asked about; its run is opened. */
export function RunPanel({ chat, stored, shown }: { chat: Chat; stored: boolean; shown: readonly string[] }) {
  const threadId = usePicked(chat, view => view.threadId), running = usePicked(chat, view => isRunning(view.state));
  const [runs, setRuns] = useState<readonly Run[] | null>(null), [problem, setProblem] = useState("");
  // Read again when a run starts, waits or ends, not for each word of an answer.
  const moment = usePicked(chat, ({ state }) => state && `${state.streamId}:${state.status}`);
  useEffect(() => {
    const session = chat.session;
    if (!session || !threadId || !moment) return;
    let current = true;
    const thread = session.thread.get(threadId);
    Promise.all([
      readAll(options => thread.listStreams(options)), readAll(options => thread.listTurns(options)),
      readAll(options => thread.listModelAttempts(options)), readAll(options => thread.listToolExecutions(options)),
    ]).then(([streams, turns, attempts, tools]) => {
      if (current) { setRuns(runTree({ streams, turns, attempts, tools })); setProblem(""); }
    }, error => { if (current) setProblem(errorOf(error).message); });
    return () => { current = false; };
  }, [chat, threadId, moment]);
  if (!stored) return <p className="text-sm text-muted-foreground">Runs of this agent are not stored. Register it through a Controller to keep them.</p>;
  if (problem) return <p role="alert" className="text-sm text-destructive">{problem}</p>;
  if (!runs?.length) return <p className="text-sm text-muted-foreground">{running ? "Running" : "Send a message to see what the agent does, step by step."}</p>;
  const chosen = runs.find(run => run.stream.outputMessageIds.some(id => shown.includes(id))) ?? runs[0];
  return <div className="flex flex-col gap-3">{runs.map(run => <RunView key={run.stream.id + (run === chosen)} run={run} open={run === chosen} />)}</div>;
}

function RunView({ run: { stream, turns }, open }: { run: Run; open: boolean }) {
  const { inputTokens, outputTokens } = stream.directUsage.metrics;
  return (
    <TraceCollapsible defaultOpen={open} className="rounded-xl border bg-card p-3 text-sm">
      <TraceCollapsibleTrigger>
        <TraceTitle className="text-foreground">{time(stream.startedAt)}</TraceTitle>
        <Badge variant={FAILED.has(stream.status) ? "destructive" : "secondary"}>{stream.status}</Badge>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="ml-0 border-0 px-0">
        <p className="mb-2 text-xs tabular-nums">
          {[duration(stream.durationMs), inputTokens.knownTotal !== null && `${tokens(inputTokens.knownTotal)} tokens in`, outputTokens.knownTotal !== null && `${tokens(outputTokens.knownTotal)} out`].filter(Boolean).join(", ")}
        </p>
        {stream.error && <Problem {...stream.error} />}
        {turns.map(({ turn, steps }) => (
          <section key={turn.id} className="mt-3">
            <h4 className="text-xs font-medium text-foreground">Turn {turn.index + 1}</h4>
            <ul className="mt-1 flex flex-col gap-1">{steps.map(step => <StepView key={step.record.id} step={step} />)}</ul>
          </section>
        ))}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function StepView({ step }: { step: Step }) {
  const { record, children } = step, failed = FAILED.has(record.status);
  const Icon = step.kind === "model" ? BotIcon : WrenchIcon;
  return (
    <li>
      <TraceCollapsible>
        <TraceCollapsibleTrigger>
          <TraceIcon className={failed ? "text-destructive" : undefined}><Icon /></TraceIcon>
          <TraceTitle className="font-mono text-foreground">{step.kind === "model" ? step.record.modelId : step.record.toolName}</TraceTitle>
          <TraceDescription>{record.status === "succeeded" ? duration(record.durationMs) : record.status}</TraceDescription>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="flex flex-col gap-2">
          {record.error && <Problem {...record.error} />}
          {step.kind === "model" ? <ModelDetails record={step.record} /> : <>
            <Json title="Arguments" value={step.record.arguments} />
            {(step.record.output ?? step.record.result) !== null && <Json title="Output" value={step.record.output ?? step.record.result!.content} />}
          </>}
        </TraceCollapsibleContent>
      </TraceCollapsible>
      {children.length > 0 && <ul className="mt-1 ml-5 flex flex-col gap-1">{children.map(child => <StepView key={child.record.id} step={child} />)}</ul>}
    </li>
  );
}

function ModelDetails({ record }: { record: Extract<Step, { kind: "model" }>["record"] }) {
  const { usage } = record;
  const rows = [
    ["Time", duration(record.durationMs)], ["To first output", duration(record.timeToFirstOutputMs)],
    ["Tokens in", tokens(usage.inputTokens)], ["From cache", tokens(usage.cacheReadInputTokens)],
    ["Tokens out", tokens(usage.outputTokens)], ["For reasoning", tokens(usage.reasoningOutputTokens)], ["Ended with", record.finishReason],
  ].filter(([, value]) => value);
  return <dl className="grid grid-cols-[1fr_auto] gap-1">{rows.map(([label, value]) => <div key={label} className="contents"><dt>{label}</dt><dd className="text-foreground tabular-nums">{value}</dd></div>)}</dl>;
}

function Problem({ code, message }: { code: string; message: string }) {
  return <p className="mb-2 wrap-anywhere text-destructive"><code>{code}</code> {message}</p>;
}

async function readAll<T>(list: (options: ExecutionListOptions<never>) => Promise<Page<T>>): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ cursor, limit: RECORDS_PER_PAGE });
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return items;
}
