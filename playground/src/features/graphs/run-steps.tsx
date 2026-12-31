import { useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import { explainError } from "@/lib/explain-error";
import { isBad, KindIcon, StatusIcon, statusName } from "@/components/marks";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Json } from "@/features/chat/code";
import { OwnRuns } from "@/features/graphs/own-runs";
import { StepDetails } from "@/features/inspector/trace-view";
import { useReveal } from "@/hooks/use-reveal";
import { duration, tokens } from "@/lib/format";
import { lineOf } from "@/lib/pretty";
import type { Route } from "@/lib/route";
import type { TraceItem } from "@/lib/trace-tree";

interface Shared {
  /** The id of the step that was opened in the drawing or the trace. */
  picked: string | null;
  /** Which pick it was; `null` while the steps cannot be seen. */
  turn: number | null;
  show: (route: Route) => void;
}

/** With what it called in turn, however deep. */
const flat = (item: TraceItem, depth = 0): { item: TraceItem; depth: number }[] => [{ item, depth }, ...item.children.flatMap(child => flat(child, depth + 1))];

/** A run of a graph to read from top to bottom: what went in, and what each node did and gave, in the order they ran. */
export function RunSteps({ root, ...shared }: Shared & { root: TraceItem }) {
  const { run, progress } = root.source.kind === "graph" ? root.source : {}, nodes = root.children;
  return (
    <ol aria-label="Steps" className="h-full divide-y overflow-y-auto text-sm">
      {run && <li className="flex flex-col gap-3 p-4"><h3 className="font-medium">Input</h3><Json title="Input" value={run.input} />{run.context && <Json title="Context" value={run.context} />}</li>}
      {nodes.map((node, index) => {
        const same = nodes.filter(({ name }) => name === node.name).length;
        return <NodeStep key={node.id} node={node} {...shared} time={same > 1 ? `time ${nodes.slice(0, index + 1).filter(({ name }) => name === node.name).length} of ${same}` : ""} />;
      })}
      {root.status === "completed" && progress?.run.state && <li className="flex flex-col gap-3 p-4"><h3 className="font-medium">State at the end</h3><Json title="State" value={progress.run.state} /></li>}
    </ol>
  );
}

function NodeStep({ node, time, ...shared }: Shared & { node: TraceItem; time: string }) {
  const { id, name, status, source } = node, current = shared.picked === id, place = useReveal<HTMLLIElement>(current, shared.turn, "start");
  if (source.kind !== "node") return null;
  return (
    <li ref={place} aria-label={time ? `${name}, ${time}` : name} aria-current={current || undefined} className={"flex flex-col gap-3 p-4 " + (current ? "bg-muted/50" : "")}>
      <div className="flex items-center gap-2">
        <KindIcon kind="node" /><h3 className="min-w-0 truncate font-medium">{name}</h3>{time && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{time}</span>}
        {status && <span className={"ml-auto flex shrink-0 items-center gap-1.5 text-xs " + (isBad(status) ? "text-destructive" : "text-muted-foreground")}>{statusName(status)}<StatusIcon status={status} /></span>}
      </div>
      {node.children.length > 0 && <div className="divide-y rounded-md border">{node.children.flatMap(agent => flat(agent)).map(({ item, depth }) => <Work key={item.id} item={item} depth={depth} {...shared} />)}</div>}
      {source.failure && <p className="wrap-anywhere text-destructive"><code>{source.failure.code}</code> {explainError(source.failure)}</p>}
      {source.update && Object.keys(source.update).length > 0 && <Json title="Update" value={source.update} />}
    </li>
  );
}

/** An agent, or one of its calls, in one line that opens to all of it. */
function Work({ item, depth, picked, turn, show }: Shared & { item: TraceItem; depth: number }) {
  const { id, name, status, source, durationMs, tokens: used } = item, [open, setOpen] = useState(false), place = useReveal<HTMLDivElement>(picked === id, turn, "start", () => setOpen(true));
  return (
    <Collapsible ref={place} open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger aria-current={picked === id || undefined} style={{ paddingLeft: `${0.5 + depth * 1.25}rem` }} className="group flex h-9 w-full items-center gap-2 pr-3 text-left text-xs outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset">
        <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90" />
        <KindIcon kind={source.kind} /><span className="shrink-0 font-medium">{name}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{source.kind === "tool" && lineOf(source.record.arguments)}</span>
        {used !== null && <span title="Tokens" className="text-muted-foreground tabular-nums">{tokens(used)}</span>}
        {durationMs !== null && <span className="text-muted-foreground tabular-nums">{duration(durationMs)}</span>}
        <StatusIcon status={status} label />
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t p-4"><StepDetails item={item}><OwnRuns item={item} show={show} /></StepDetails></CollapsibleContent>
    </Collapsible>
  );
}
