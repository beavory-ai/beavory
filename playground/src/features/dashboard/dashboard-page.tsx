import { useCallback, useState } from "react";
import type { AgentInfo, BeavoryClient } from "@beavory/client";
import { ActivityIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Choice } from "@/components/choice";
import { KindIcon } from "@/components/marks";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { RunChart } from "@/features/dashboard/run-chart";
import { NotStored } from "@/features/system/not-stored";
import { RunTable } from "@/features/system/run-table";
import { usePolled } from "@/hooks/use-polled";
import { duration, tokens } from "@/lib/format";
import type { Route } from "@/lib/route";
import { ALL, listRuns, newestFirst, runRoute, type Kind } from "@/lib/run-list";
import { bucketsOf, bucketStarts, isFailed, SPANS, totalsOf, type Span } from "@/lib/statistics";

/** It reads every run of the period, so less often than a list. */
const POLL_MS = 60_000;
// shortcut: counts at most this many runs of all agents, and of all graphs, until the server can count
const MAX_RUNS = 500;
const MAX_FAILURES = 5;
const share = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });

/** How the agents and graphs of the server did lately. */
export function DashboardPage({ client, agents, show }: { client: BeavoryClient; agents: readonly AgentInfo[]; show: (route: Route) => void }) {
  const [span, setSpan] = useState<Span>("Last 7 days");
  const { value, problem } = usePolled(useCallback(async () => {
    const starts = bucketStarts(span), options = { status: ALL, since: starts[0]!, limit: MAX_RUNS } as const;
    const graphs = (await client.listGraphs()).map(({ id }) => id), stored = agents.filter(({ links }) => links.sessions !== undefined).map(({ id }) => id);
    const [ofAgents, ofGraphs] = await Promise.all([listRuns(client, "agents", stored, options), listRuns(client, "graphs", graphs, options)]);
    const sources = ([["agents", stored, ofAgents.rows], ["graphs", graphs, ofGraphs.rows]] as const).flatMap(([kind, ids, rows]) => ids.map(id => ({ kind, id, totals: totalsOf(rows.filter(({ owner }) => owner === id)) })));
    const rows = newestFirst([...ofAgents.rows, ...ofGraphs.rows]);
    return { sources, agents: totalsOf(ofAgents.rows), all: totalsOf(rows), buckets: bucketsOf(rows, starts), failures: rows.filter(isFailed).slice(0, MAX_FAILURES), cut: ofAgents.more || ofGraphs.more };
  }, [client, agents, span]), POLL_MS);
  const open = (kind: Kind, id: string) => show(kind === "agents" ? { page: "agents", agentId: id, threadId: null } : { page: "graphs", graphId: id, runId: null });
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-4 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <Choice label="Period" value={span} onChange={next => setSpan(next as Span)} options={(Object.keys(SPANS) as Span[]).map(name => [name, name])} />
        {value?.cut && <p className="text-muted-foreground">Many runs: only the newest {MAX_RUNS} of agents and of graphs are counted.</p>}
      </div>
      {problem && <p role="alert" className="text-destructive">{problem}</p>}
      {value && <>
        <dl className="-mx-4 grid shrink-0 grid-cols-2 gap-px border-y bg-border lg:grid-cols-4">
          <Tile label="Runs">{tokens(value.all.runs)}</Tile>
          <Tile label="Failed or cut off" bad={value.all.failed > 0} note={value.all.runs > 0 ? share.format(value.all.failed / value.all.runs) : undefined}>{tokens(value.all.failed)}</Tile>
          <Tile label="Median time of an agent run">{duration(value.agents.medianMs) || "–"}</Tile>
          <Tile label="Tokens of agents">{tokens(value.agents.tokens) || "–"}</Tile>
        </dl>
        <RunChart buckets={value.buckets} span={span} />
        <Section title="Agents and graphs">
          {value.sources.length === 0 ? <EmptyState icon={ActivityIcon} title="Nothing on this server stores its runs" /> : (
            <div className="bleed">
              <Table>
                <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Kind</TableHead><TableHead className="text-right">Runs</TableHead><TableHead className="text-right">Failed</TableHead><TableHead className="text-right">Median time</TableHead><TableHead className="text-right">Tokens</TableHead></TableRow></TableHeader>
                <TableBody>
                  {value.sources.map(({ kind, id, totals }) => (
                    <TableRow key={kind + id} className="cursor-pointer" onClick={() => open(kind, id)}>
                      <TableCell><span className="flex max-w-64 items-center gap-2"><KindIcon kind={kind === "agents" ? "agent" : "graph"} /><button type="button" className="truncate rounded-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{id}</button></span></TableCell>
                      <TableCell className="text-muted-foreground">{kind === "agents" ? "Agent" : "Graph"}</TableCell>
                      <TableCell className="text-right tabular-nums">{tokens(totals.runs)}</TableCell>
                      <TableCell className={"text-right tabular-nums" + (totals.failed ? " text-destructive" : "")}>{tokens(totals.failed)}</TableCell>
                      <TableCell className="text-right tabular-nums">{duration(totals.medianMs) || "–"}</TableCell>
                      <TableCell className="text-right tabular-nums">{tokens(totals.tokens) || "–"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <p className="text-xs text-muted-foreground">The time of a graph includes waiting for a person. The server does not store the tokens of a graph.</p>
          <NotStored agents={agents} />
        </Section>
        {value.failures.length > 0 && <Section title="Latest failures"><RunTable rows={value.failures} onPick={row => show(runRoute(row))} /></Section>}
      </>}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <section aria-label={title} className="flex min-w-0 flex-col gap-2"><h3 className="font-medium">{title}</h3>{children}</section>;
}
function Tile({ label, note, bad = false, children }: { label: string; note?: string; bad?: boolean; children: React.ReactNode }) {
  return <div className="flex flex-col gap-2 bg-background px-4 py-3"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="flex items-baseline gap-2"><span className={"text-2xl font-medium tracking-tight tabular-nums" + (bad ? " text-destructive" : "")}>{children}</span>{note && <span className="text-muted-foreground">{note}</span>}</dd></div>;
}
