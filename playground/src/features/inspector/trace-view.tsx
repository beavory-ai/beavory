import { useEffect, useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import { Column, Columns, Divider } from "@/components/columns";
import { isBad, KIND_NAMES, KindIcon, StatusIcon, statusName } from "@/components/marks";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Json } from "@/features/chat/code";
import { Message, Messages, ModelRequest, RecordedModelRequest, type ReadThread } from "@/features/inspector/model-request";
import { useReveal } from "@/hooks/use-reveal";
import { useWide } from "@/hooks/use-wide";
import { duration, time, tokens } from "@/lib/format";
import { timeSpan } from "@/lib/run-tree";
import { whyClosed } from "@/lib/runs";
import { findItem, type TraceItem } from "@/lib/trace-tree";

/** From this many pixels the steps and one of them lie beside each other. */
const BESIDE = 480, MIN_STEPS = 120, MIN_STEP = 200;

interface Props {
  root: TraceItem;
  /** The id of the step that is shown; one that is not there shows the whole run. */
  picked: string | null;
  onPick: (id: string) => void;
  /** Which pick it was, when steps are picked outside of the tree too; `null` while the tree cannot be seen. */
  turn?: number | null;
  /** Reads the chat of the run; a graph has none. */
  thread?: ReadThread;
  /** What a person can do about a step, above what it got and gave. */
  action?: (item: TraceItem) => React.ReactNode;
}

/** The steps of a run as a tree, and all of the one that was picked: beside it, or below where there is no room. */
export function TraceView({ root, picked, onPick, turn = null, thread, action }: Props) {
  const item = findItem(root, ({ id }) => id === picked) ?? root;
  const { place, wide } = useWide<HTMLDivElement>(BESIDE);
  return (
    <div ref={place} className="flex h-full min-h-0 min-w-0 flex-col">
      <Columns id="trace" shown={["trace-steps", "trace-step"]} stacked={!wide}>
        <Column id="trace-steps" size="40%" min={MIN_STEPS}><nav aria-label="Steps" className="@container min-h-0 flex-1 overflow-y-auto p-2"><Branch item={item} root={root} branch={root} turn={turn} onPick={onPick} /></nav></Column>
        <Divider label="Size of the steps" />
        <Column id="trace-step" min={MIN_STEP}><section aria-label="Step" className="min-h-0 min-w-0 flex-1 overflow-y-auto p-4 text-sm"><StepDetails key={item.id} item={item} thread={thread}>{action?.(item)}</StepDetails></section></Column>
      </Columns>
    </div>
  );
}

/** `root` is what the time of a step is measured in: its run, not the days of a chat. */
function Branch({ branch, item, root, turn, onPick, inChat: ofChat = false }: { branch: TraceItem; item: TraceItem; root: TraceItem; inChat?: boolean; turn: number | null; onPick: (id: string) => void }) {
  const { id, name, status, durationMs, tokens: used, children, source } = branch, inChat = source.kind === "chat", holds = findItem(branch, ({ id }) => id === item.id) !== undefined;
  // A long chat starts with only the run that is shown open.
  const [open, setOpen] = useState(holds || !ofChat);
  useEffect(() => { if (holds) setOpen(true); }, [holds]);
  const span = branch === root ? null : timeSpan(root, branch), current = item.id === id, place = useReveal<HTMLDivElement>(current, turn, "nearest");
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div ref={place} className={"flex items-center rounded-md pr-2 hover:bg-muted " + (current ? "bg-muted" : "")}>
        {children.length > 0 ? <CollapsibleTrigger aria-label={`Steps of ${name}`} className="group flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"><ChevronDownIcon className="size-3.5 -rotate-90 transition-transform group-data-panel-open:rotate-0" /></CollapsibleTrigger> : <span className="w-6 shrink-0" />}
        <button type="button" aria-current={current || undefined} onClick={() => onPick(id)} className="flex min-w-0 flex-1 flex-col gap-1 rounded py-1.5 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className="flex w-full items-center gap-2">
            <KindIcon kind={source.kind} />
            <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
            {/* Names come first in a narrow column; the step itself has its tokens and time. */}
            {used !== null && (branch !== root || ofChat || inChat) && <span className="text-muted-foreground tabular-nums hidden @xs:inline">{tokens(used)}</span>}
            {durationMs !== null && <span className="text-muted-foreground tabular-nums hidden @2xs:inline">{duration(durationMs)}</span>}
            {status && <StatusIcon status={status} label />}
          </span>
          {span && <span aria-hidden className="relative ml-7 h-0.5 rounded-full bg-border"><span className={"absolute inset-y-0 min-w-0.5 rounded-full " + (isBad(status) ? "bg-destructive" : "bg-muted-foreground")} style={{ left: span.left + "%", width: span.width + "%" }} /></span>}
        </button>
      </div>
      {children.length > 0 && <CollapsibleContent className="ml-3 border-l pl-1">{children.map(child => <Branch key={child.id} branch={child} item={item} root={inChat ? child : root} inChat={inChat} turn={turn} onPick={onPick} />)}</CollapsibleContent>}
    </Collapsible>
  );
}

/** All of one step. `thread` reads the chat of an agent run. */
export function StepDetails({ item, thread, children }: { item: TraceItem; thread?: ReadThread; children: React.ReactNode }) {
  const { source, name, status } = item;
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <header className="flex flex-col gap-3">
        <div className="flex min-w-0 items-center gap-2"><KindIcon kind={source.kind} /><h3 className="min-w-0 truncate text-base font-semibold">{name}</h3><span className="text-xs text-muted-foreground">{KIND_NAMES[source.kind]}</span></div>
        <dl className="flex flex-wrap gap-x-6 gap-y-2 text-xs">
          {status && <Fact label="Status"><span className={"flex items-center gap-1 " + (isBad(status) ? "text-destructive" : "")}><StatusIcon status={status} />{statusName(status)}</span></Fact>}
          {factsOf(item).map(([label, value]) => value && <Fact key={label} label={label}>{value}</Fact>)}
        </dl>
      </header>
      <Trouble item={item} />
      {children}
      <Got item={item} thread={thread} />
      <Gave item={item} />
      <Stored item={item} />
    </div>
  );
}
function Fact({ label, children }: { label: string; children: React.ReactNode }) { return <div className="flex flex-col gap-0.5"><dt className="text-muted-foreground">{label}</dt><dd className="font-medium tabular-nums">{children}</dd></div>; }

function factsOf({ source, startedAt, durationMs }: TraceItem): readonly (readonly [string, string | null])[] {
  const when = [["Time", duration(durationMs)], ["Started", startedAt && time(startedAt)]] as const;
  if (source.kind === "chat") {
    const sum = (of: "inputTokens" | "outputTokens") => source.runs.reduce((all, { stream }) => all + (stream.directUsage.metrics[of].knownTotal ?? 0), 0);
    return [["Runs", String(source.runs.length)], ...when, ["Tokens in", tokens(sum("inputTokens"))], ["Tokens out", tokens(sum("outputTokens"))]];
  }
  if (source.kind === "agent") {
    const { inputTokens, outputTokens } = source.run.stream.directUsage.metrics;
    return [["Agent", source.run.stream.agentId], ...when, ["Tokens in", tokens(inputTokens.knownTotal)], ["Tokens out", tokens(outputTokens.knownTotal)]];
  }
  if (source.kind === "model") {
    const { usage, timeToFirstOutputMs, finishReason, providerId } = source.record;
    return [...when, ["To first output", duration(timeToFirstOutputMs)], ["Tokens in", tokens(usage.inputTokens)], ["From cache", tokens(usage.cacheReadInputTokens)], ["Tokens out", tokens(usage.outputTokens)],
    ["For reasoning", tokens(usage.reasoningOutputTokens)], ["Ended with", finishReason], ["Provider", providerId]];
  }
  return when;
}

/** Why it did not end well. */
function Trouble({ item: { source, status } }: { item: TraceItem }) {
  if (source.kind === "chat") return null;
  const error = source.kind === "agent" ? source.run.stream.error : source.kind === "graph" ? source.progress.run.error : source.kind === "node" ? source.failure : source.record.error;
  const reason = source.kind === "agent" ? source.run.stream.reason : source.kind === "graph" ? source.progress.run.reason : null;
  return (
    <>
      {error && <p className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 wrap-anywhere text-destructive"><code>{error.code}</code> {error.message}</p>}
      {!error && status === "cancelled" && (source.kind === "agent" || source.kind === "graph") && <p className="text-muted-foreground">{whyClosed(reason)}</p>}
      {!error && status === "stopped" && reason && <p className="text-muted-foreground">It stopped: {reason}</p>}
    </>
  );
}

function Got({ item: { source }, thread }: { item: TraceItem; thread?: ReadThread }) {
  switch (source.kind) {
    case "chat": return source.runs[0] && <Part title="Conversation"><Messages messages={[...source.runs[0].messages.values()]} /></Part>;
    case "agent": {
      const asked = source.run.messages.get(source.run.stream.triggerMessageId ?? "");
      return asked && <Part title="Input"><Message message={asked} /></Part>;
    }
    case "model": {
      const { run, record } = source, request = run.graph ? <RecordedModelRequest call={record} run={run} /> : thread && <ModelRequest key={record.id} call={record} agentId={run.stream.agentId} thread={thread} />;
      return request && <Part title="What the model saw">{request}</Part>;
    }
    case "tool": return <Part title="Input"><Json title="Arguments" value={source.record.arguments} /></Part>;
    case "graph": return source.run && <Part title="Input"><Json title="Input" value={source.run.input} />{source.run.context && <Json title="Context" value={source.run.context} />}</Part>;
    case "node": return source.before && <Part title="Input"><Json title="State before" value={source.before} /></Part>;
  }
}

function Gave({ item: { source } }: { item: TraceItem }) {
  switch (source.kind) {
    case "agent": {
      const { stream, messages } = source.run, said = stream.outputMessageIds.flatMap(id => messages.get(id) ?? []).findLast(({ role }) => role === "assistant");
      if (stream.output !== null) return <Part title="Output"><Json title="Output" value={stream.output} /></Part>;
      return said && <Part title="Output"><Message message={said} /></Part>;
    }
    case "model": {
      const said = source.run.messages.get(source.record.responseMessageId ?? "");
      return said && <Part title="Output"><Message message={said} /></Part>;
    }
    case "tool": {
      const given = source.record.output ?? source.record.result?.content;
      return given !== undefined && <Part title="Output"><Json title="Result" value={given} /></Part>;
    }
    case "graph": return source.progress.run.state && <Part title="Output"><Json title="State" value={source.progress.run.state} /></Part>;
    case "node": return source.update && <Part title="Output"><Json title="Update" value={source.update} /></Part>;
  }
}

/** The record of the step as the database has it. */
function Stored({ item: { source } }: { item: TraceItem }) {
  const record = source.kind === "agent" ? source.run.stream : source.kind === "graph" ? source.run : source.kind === "model" || source.kind === "tool" ? source.record : undefined;
  return record && <Part title="Stored record"><Json schema title="JSON" value={record} /></Part>;
}

function Part({ title, children }: { title: string; children: React.ReactNode }) {
  return <section aria-label={title} className="flex min-w-0 flex-col gap-2"><h4 className="font-medium">{title}</h4>{children}</section>;
}
