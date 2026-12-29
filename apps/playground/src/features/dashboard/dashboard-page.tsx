import { useCallback } from "react";
import type { AgentInfo, BeavoryClient } from "@beavory/client";
import { PlayIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RunTable } from "@/features/system/run-table";
import { usePolled } from "@/hooks/use-polled";
import type { Route, TraceFilter } from "@/lib/route";
import { ALL, listRuns, newestFirst, WAITING, type Row, type Status } from "@/lib/run-list";
import { CUT_OFF, sinceOf, type Period } from "@/lib/runs";

/** It asks several questions of every agent and graph, so less often than a list. */
const POLL_MS = 10_000;
const MAX_COUNTED = 100, RECENT = 10;
const FAILURES: Period = "Last 24 hours";

interface Found { rows: Row[]; more: boolean }

/** What needs somebody now, and what can be run. */
export function DashboardPage({ client, agents, show }: { client: BeavoryClient; agents: readonly AgentInfo[]; show: (route: Route) => void }) {
  const { value, problem } = usePolled(useCallback(async () => {
    const graphs = (await client.listGraphs()).map(({ id }) => id), stored = agents.filter(({ links }) => links.sessions !== undefined).map(({ id }) => id);
    const find = async (status: Status, since: number | null, limit: number): Promise<Found> => {
      const lists = await Promise.all([listRuns(client, "agents", stored, { status, since, limit }), listRuns(client, "graphs", graphs, { status, since, limit })]);
      const rows = newestFirst(lists.flatMap(list => list.rows));
      return { rows: rows.slice(0, limit), more: rows.length > limit || lists.some(({ more }) => more) };
    };
    const [waiting, cutOff, failed, recent] = await Promise.all([find(WAITING, null, MAX_COUNTED), find(CUT_OFF, null, MAX_COUNTED), find("failed", sinceOf(FAILURES), MAX_COUNTED), find(ALL, null, RECENT)]);
    return { graphs, waiting, cutOff, failed, recent };
  }, [client, agents]), POLL_MS);
  /** Agents and graphs have a list each, so it opens the one with the newest of them. */
  const traces = ({ rows }: Found, filter: TraceFilter) => show({ page: "traces", filter: { kind: rows[0] && isGraph(rows[0]) ? "graphs" : "agents", ...filter } });
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-4 text-sm">
      {problem && <p role="alert" className="text-destructive">{problem}</p>}
      <div className="grid gap-3 sm:grid-cols-3">
        <Count label="Waiting for approval" found={value?.waiting} onOpen={() => show({ page: "approvals" })} />
        <Count label="Cut off" found={value?.cutOff} onOpen={() => traces(value!.cutOff, { status: CUT_OFF })} />
        <Count label="Failed in 24 hours" found={value?.failed} onOpen={() => traces(value!.failed, { status: "failed", period: FAILURES })} />
      </div>
      <div className="grid gap-6 md:grid-cols-2">
        <Runnable title="Agents" ids={agents.map(({ id }) => id)} onRun={agentId => show({ page: "agents", agentId, threadId: null })} />
        <Runnable title="Graphs" ids={value?.graphs} onRun={graphId => show({ page: "graphs", graphId, runId: null })} />
      </div>
      <section className="flex min-w-0 flex-col gap-2">
        <h3 className="font-medium">Recent runs</h3>
        {value && value.recent.rows.length === 0 && <p className="text-muted-foreground">No runs yet.</p>}
        {value && value.recent.rows.length > 0 && <RunTable rows={value.recent.rows} owner="From" withTokens onPick={({ owner, run }) => show("runId" in run ? { page: "graphs", graphId: owner, runId: run.runId } : { page: "agents", agentId: owner, threadId: run.threadId })} />}
      </section>
    </div>
  );
}

const isGraph = ({ run }: Row): boolean => "runId" in run;

function Count({ label, found, onOpen }: { label: string; found: Found | undefined; onOpen: () => void }) {
  return (
    <button type="button" disabled={!found} onClick={onOpen} className="flex flex-col items-start gap-1 rounded-md border p-3 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-xl font-medium tabular-nums">{found ? found.rows.length + (found.more ? "+" : "") : "–"}</span>
    </button>
  );
}
function Runnable({ title, ids, onRun }: { title: string; ids: readonly string[] | undefined; onRun: (id: string) => void }) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="font-medium">{title}</h3>
      {ids?.length === 0 && <p className="text-muted-foreground">This server has none.</p>}
      {ids && ids.length > 0 && (
        <ul className="divide-y rounded-md border">
          {ids.map(id => <li key={id} className="flex items-center gap-2 py-1.5 pr-1.5 pl-3"><span className="min-w-0 flex-1 truncate">{id}</span><Button variant="outline" size="xs" aria-label={`Run ${id}`} onClick={() => onRun(id)}><PlayIcon />Run</Button></li>)}
        </ul>
      )}
    </section>
  );
}
