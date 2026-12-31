import { Fragment, useEffect, useState } from "react";
import type { StreamData } from "@beavory/client";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { explainError } from "@/lib/explain-error";
import { Column, Columns, Divider } from "@/components/columns";
import { isBad, KIND_NAMES, KindIcon, StatusIcon, statusName } from "@/components/marks";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Choice } from "@/components/choice";
import { Code, Json, ViewChoice, type DataView } from "@/features/chat/code";
import { Box, MessageBox, SystemBox } from "@/features/inspector/box";
import { Prompt, useModelRequest, type ReadThread, type RequestAnswer } from "@/features/inspector/model-request";
import { useReveal } from "@/hooks/use-reveal";
import { useWide } from "@/hooks/use-wide";
import { duration, json, time, tokens } from "@/lib/format";
import { callsOf, messagesOf, timeSpan } from "@/lib/run-tree";
import { whyClosed } from "@/lib/runs";
import { CHAT, findItem, modelsOf, onlyModel, pathTo, type TraceItem } from "@/lib/trace-tree";

const ALL_STEPS = "";
/** From this many pixels the steps and one of them lie beside each other. */
const BESIDE = 480, MIN_STEPS = 120, MIN_STEP = 200;

interface Props {
  root: TraceItem;
  /** The run of a chat that is shown first, without the others. */
  part?: string;
  /** The id of the step that is shown; one that is not there shows the whole run. */
  picked: string | null;
  onPick: (id: string) => void;
  /** Which pick it was, when steps are picked outside of the tree too; `null` while the tree cannot be seen. */
  turn?: number | null;
  /** Reads the chat of the run; a graph has none. */
  thread?: ReadThread;
  /** What a person can do about a step, above what it got and gave. */
  action?: (item: TraceItem) => React.ReactNode;
  /** The level above all of this. */
  up?: { name: string; open: () => void };
}

/** The steps of a run as a tree, and all of the one that was picked: beside it, or below where there is no room. */
export function TraceView({ root: all, part: first = CHAT, picked, onPick, turn = null, thread, action, up }: Props) {
  const [part, setPart] = useState(first), [model, setModel] = useState(ALL_STEPS), ofChat = all.source.kind === "chat", models = ofChat ? modelsOf(all) : [];
  // A step of another run was picked outside of the tree: the whole chat has it.
  const one = all.children.find(({ id }) => ofChat && id === part), chosen = one && (picked === null || findItem(one, ({ id }) => id === picked)) ? one : all;
  const root = models.includes(model) ? onlyModel(chosen, model) : chosen, item = findItem(root, ({ id }) => id === picked) ?? root, levels = pathTo(all, item.id);
  const { place, wide } = useWide<HTMLDivElement>(BESIDE);
  return (
    <div ref={place} className="flex h-full min-h-0 min-w-0 flex-col">
      {(up || levels.length > 1 || models.length > 1) && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
          <nav aria-label="Levels" className="flex min-w-0 flex-1 flex-wrap items-center gap-1 text-xs">
            {up && <Level onClick={up.open}>{up.name}</Level>}
            {levels.map(({ id, name, source }, index) => (
              <Fragment key={id}>
                {(up || index > 0) && <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
                <KindIcon kind={source.kind} />
                {id === item.id ? <span className="max-w-48 truncate px-1.5 font-medium">{name}</span> : <Level onClick={() => { if (id === CHAT) setPart(CHAT); onPick(id); }}>{name}</Level>}
              </Fragment>
            ))}
          </nav>
          {models.length > 1 && <Choice label="Model" className="max-w-64" value={models.includes(model) ? model : ALL_STEPS} onChange={setModel} options={[[ALL_STEPS, "All models"], ...models.map(id => [id, id] as const)]} />}
        </div>
      )}
      <Columns id="trace" shown={["trace-steps", "trace-step"]} stacked={!wide}>
        <Column id="trace-steps" size="40%" min={MIN_STEPS}><nav aria-label="Steps" className="@container min-h-0 flex-1 overflow-y-auto p-2"><Branch key={root.id + model} item={item} root={root} branch={root} spread={models.includes(model)} turn={turn} onPick={onPick} /></nav></Column>
        <Divider label="Size of the steps" />
        <Column id="trace-step" min={MIN_STEP}><section aria-label="Step" className="min-h-0 min-w-0 flex-1 overflow-y-auto p-4 text-sm"><StepDetails key={item.id} item={item} thread={thread}>{action?.(item)}</StepDetails></section></Column>
      </Columns>
    </div>
  );
}

function Level({ onClick, children }: { onClick: () => void; children: React.ReactNode }) { return <button type="button" onClick={onClick} className="max-w-48 truncate rounded px-1.5 py-0.5 text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">{children}</button>; }

/** `root` is what the time of a step is measured in: its run, not the days of a chat. */
function Branch({ branch, item, root, turn, onPick, spread, inChat: ofChat = false }: { branch: TraceItem; item: TraceItem; root: TraceItem; inChat?: boolean; /** Every run open: only the calls that were asked for are left. */ spread: boolean; turn: number | null; onPick: (id: string) => void }) {
  const { id, name, status, durationMs, tokens: used, children, source } = branch, inChat = source.kind === "chat", holds = findItem(branch, ({ id }) => id === item.id) !== undefined;
  // A long chat starts with only the run that is shown open.
  const [open, setOpen] = useState(holds || !ofChat || spread);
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
      {children.length > 0 && <CollapsibleContent className="ml-3 border-l pl-1">{children.map(child => <Branch key={child.id} branch={child} item={item} root={inChat ? child : root} inChat={inChat} spread={spread} turn={turn} onPick={onPick} />)}</CollapsibleContent>}
    </Collapsible>
  );
}

/** Which view the reader wants, also of the next step. */
let lastView: DataView = "Pretty";

/** All of one step: what matters to read, or all that is stored. `thread` reads the chat of an agent run. */
export function StepDetails({ item, thread, children }: { item: TraceItem; thread?: ReadThread; children: React.ReactNode }) {
  const { source, name, status } = item, [view, setView] = useState(lastView);
  const run = source.kind === "chat" ? source.runs.at(-1) : source.kind === "agent" || source.kind === "model" ? source.run : undefined;
  const request = useModelRequest(run, source.kind === "model" ? source.record : run && callsOf(run).find(({ purpose }) => purpose !== "auxiliary"), thread);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <header className="flex flex-col gap-3">
        <div className="flex min-w-0 items-center gap-2"><KindIcon kind={source.kind} /><h3 className="min-w-0 truncate text-base font-semibold">{name}</h3><span className="flex-1 text-xs whitespace-nowrap text-muted-foreground">{KIND_NAMES[source.kind]}</span><ViewChoice of="the step" view={view} onView={next => { lastView = next; setView(next); }} /></div>
        <dl className="flex flex-wrap gap-x-6 gap-y-2 text-xs">
          {status && <Fact label="Status"><span className={"flex items-center gap-1 " + (isBad(status) ? "text-destructive" : "")}><StatusIcon status={status} />{statusName(status)}</span></Fact>}
          {factsOf(item).map(([label, value]) => value && <Fact key={label} label={label}>{value}</Fact>)}
        </dl>
      </header>
      <Trouble item={item} />
      {children}
      {view === "JSON" ? <Code tall title="JSON" language="json" value={json(storedOf(item, request))} /> : <Read item={item} request={request} />}
    </div>
  );
}
function Fact({ label, children }: { label: string; children: React.ReactNode }) { return <div className="flex flex-col gap-0.5"><dt className="text-muted-foreground">{label}</dt><dd className="font-medium tabular-nums">{children}</dd></div>; }

type TokenMetric = keyof StreamData["directUsage"]["metrics"];
/** The same for a call, a turn and a thread; what the provider did not count is not there. */
const tokenFacts = (of: (metric: TokenMetric) => number | null) => [["Total tokens", tokens(of("totalTokens"))], ["Tokens in", tokens(of("inputTokens"))], ["From cache", tokens(of("cacheReadInputTokens"))], ["Tokens out", tokens(of("outputTokens"))], ["For reasoning", tokens(of("reasoningOutputTokens"))]] as const;
function factsOf({ source, startedAt, durationMs }: TraceItem): readonly (readonly [string, string | null])[] {
  const when = [["Time", duration(durationMs)], ["Started", startedAt && time(startedAt)]] as const;
  if (source.kind === "chat") {
    const known = (of: TokenMetric) => source.runs.flatMap(({ stream }) => stream.directUsage.metrics[of].knownTotal ?? []);
    return [["Turns", String(source.runs.length)], ...when, ...tokenFacts(of => known(of).length ? known(of).reduce((sum, value) => sum + value) : null)];
  }
  if (source.kind === "agent") {
    const { agentId, directUsage: { metrics } } = source.run.stream;
    return [["Agent", agentId], ...when, ...tokenFacts(of => metrics[of].knownTotal)];
  }
  if (source.kind === "model") {
    const { usage, timeToFirstOutputMs, finishReason, providerId } = source.record;
    return [...when, ["To first output", duration(timeToFirstOutputMs)], ...tokenFacts(of => usage[of]), ["Ended with", finishReason], ["Provider", providerId]];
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
      {error && <p className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 wrap-anywhere text-destructive"><code>{error.code}</code> {explainError(error)}</p>}
      {!error && status === "cancelled" && (source.kind === "agent" || source.kind === "graph") && <p className="text-muted-foreground">{whyClosed(reason)}</p>}
      {!error && status === "stopped" && reason && <p className="text-muted-foreground">It stopped: {reason}</p>}
    </>
  );
}

/** What a person looks for in a step. */
function Read({ item: { source }, request }: { item: TraceItem; request: RequestAnswer }) {
  const system = request.view && <SystemBox instructions={request.view.instructions} />;
  switch (source.kind) {
    case "chat": {
      const [first] = source.runs;
      return <Messages>{system}{[...first?.messages.values() ?? []].map(message => <MessageBox key={message.id} message={message} run={first} />)}</Messages>;
    }
    case "agent": {
      const { run } = source, messages = messagesOf(run);
      return (
        <>
          <Messages>{system}{messages.map((message, index) => <MessageBox key={message.id} message={message} run={run} open={index === 0 || index === messages.length - 1} />)}</Messages>
          {run.stream.output !== null && <Box title="Output" open><Json only="Pretty" title="Data" value={run.stream.output} /></Box>}
        </>
      );
    }
    case "model": {
      const { run, record } = source, said = run.messages.get(record.responseMessageId ?? "");
      return <><Prompt request={request} call={record} run={run} />{said && <MessageBox message={said} run={run} title="Completion" open />}</>;
    }
    case "tool": {
      const given = source.record.output ?? source.record.result?.content;
      return <><Box title="Input" open><Json only="Pretty" title="Arguments" value={source.record.arguments} /></Box>{given !== undefined && <Box title="Output" open><Json only="Pretty" title="Result" value={given} /></Box>}</>;
    }
    case "graph": {
      const { run, progress: { run: { state } } } = source;
      return <>{run && <Box title="Input" open><Json only="Pretty" title="Input" value={run.input} />{run.context && <Json only="Pretty" title="Context" value={run.context} />}</Box>}{state && <Box title="Output" open><Json only="Pretty" title="State" value={state} /></Box>}</>;
    }
    case "node": return <>{source.before && <Box title="Input" open><Json only="Pretty" title="State before" value={source.before} /></Box>}{source.update && <Box title="Output" open><Json only="Pretty" title="Update" value={source.update} /></Box>}</>;
  }
}
const Messages = ({ children }: { children: React.ReactNode }) => <section aria-label="Messages" className="flex min-w-0 flex-col gap-2">{children}</section>;

/** Everything there is of a step, as it is stored. */
function storedOf({ source }: TraceItem, { view }: RequestAnswer): unknown {
  switch (source.kind) {
    case "chat": return { instructions: view?.instructions, runs: source.runs.map(({ stream }) => stream), messages: [...source.runs[0]?.messages.values() ?? []] };
    case "agent": return { run: source.run.stream, instructions: view?.instructions, messages: messagesOf(source.run) };
    case "model": return { call: source.record, prompt: view, completion: source.run.messages.get(source.record.responseMessageId ?? "") };
    case "tool": return source.record;
    case "graph": return source.run ?? source.progress.run;
    case "node": return { before: source.before, update: source.update, interrupt: source.asked, error: source.failure };
  }
}
