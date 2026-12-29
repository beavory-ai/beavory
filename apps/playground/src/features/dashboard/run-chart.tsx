import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { axisTop, SPANS, type Bucket, type Span } from "@/lib/statistics";

const MAX_LABELS = 8;
const FORMATS = {
  hour: { axis: new Intl.DateTimeFormat(undefined, { hour: "numeric" }), full: new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" }) },
  day: { axis: new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }), full: new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" }) },
} as const;

/** How many runs started in each hour or day, and how many of them failed. */
export function RunChart({ buckets, span }: { buckets: readonly Bucket[]; span: Span }) {
  const top = axisTop(Math.max(...buckets.map(({ runs }) => runs))), { unit } = SPANS[span], format = FORMATS[unit], every = Math.ceil(buckets.length / MAX_LABELS);
  const height = (count: number) => ({ height: count / top * 100 + "%" });
  return (
    <figure aria-label="Runs over time" className="flex min-w-0 flex-col gap-3 rounded-lg border p-4">
      <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="mr-auto font-medium">Runs per {unit}</span>
        <Key className="bg-muted-foreground">Did not fail</Key><Key className="bg-destructive">Failed or cut off</Key>
      </figcaption>
      <div aria-hidden className="grid grid-cols-[auto_1fr] gap-x-2 text-xs text-muted-foreground tabular-nums">
        <div className="flex h-40 flex-col justify-between text-right leading-none"><span className="-translate-y-1/2">{top}</span><span>{top / 2}</span><span className="translate-y-1/2">0</span></div>
        <div className="relative h-40">
          {["top-0", "top-1/2", "top-full"].map(line => <div key={line} className={"absolute inset-x-0 border-t " + line} />)}
          <div className="absolute inset-0 flex">
            {buckets.map(({ start, runs, failed }) => (
              <Tooltip key={start}>
                <TooltipTrigger render={<div />} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-0.5 hover:bg-muted/60">
                  {failed > 0 && <div className="w-3/5 max-w-6 shrink-0 rounded-t-sm bg-destructive" style={height(failed)} />}
                  {runs > failed && <div className={"w-3/5 max-w-6 bg-muted-foreground" + (failed ? "" : " rounded-t-sm")} style={height(runs - failed)} />}
                </TooltipTrigger>
                <TooltipContent>{format.full.format(start)}: {runs} {runs === 1 ? "run" : "runs"}{failed > 0 && `, ${failed} failed or cut off`}</TooltipContent>
              </Tooltip>
            ))}
          </div>
        </div>
        <div className="col-start-2 mt-2 flex">
          {/* Counted from the right, so that now always has its label. */}
          {buckets.map(({ start }, index) => <span key={start} className="flex min-w-0 flex-1 justify-center whitespace-nowrap">{(buckets.length - 1 - index) % every === 0 && <span>{format.axis.format(start)}</span>}</span>)}
        </div>
      </div>
      <table className="sr-only">
        <thead><tr><th>Start</th><th>Runs</th><th>Failed or cut off</th></tr></thead>
        <tbody>{buckets.map(({ start, runs, failed }) => <tr key={start}><td>{format.full.format(start)}</td><td>{runs}</td><td>{failed}</td></tr>)}</tbody>
      </table>
    </figure>
  );
}

function Key({ className, children }: { className: string; children: string }) {
  return <span className="flex items-center gap-1.5 text-xs text-muted-foreground"><span className={"size-2 rounded-[2px] " + className} />{children}</span>;
}
