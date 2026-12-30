import { useCallback, useMemo, useState } from "react";
import type { AgentInfo, BeavoryClient, GraphRunData, ListedStreamData } from "@beavory/client";
import { Choice } from "@/components/choice";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { readRuns } from "@/features/inspector/run-panel";
import { RunScores } from "@/features/datasets/run-scores";
import { OwnRuns } from "@/features/graphs/own-runs";
import { TraceView } from "@/features/inspector/trace-view";
import { NotStored } from "@/features/system/not-stored";
import { RunTable } from "@/features/system/run-table";
import { Split } from "@/features/system/split";
import { useRunTexts } from "@/hooks/use-run-texts";
import { usePolled } from "@/hooks/use-polled";
import { errorOf, type ChatStore } from "@/lib/chat-store";
import { storedProgress } from "@/lib/graph-progress";
import { startGraph } from "@/lib/graph-run";
import { readAll } from "@/lib/read-all";
import { ALL, listRuns, STATUSES, WAITING, type Kind, type Row, type Status } from "@/lib/run-list";
import { CUT_OFF, PERIODS, RUNS_PER_PAGE, sinceOf, type Period } from "@/lib/runs";
import type { Route, TraceFilter } from "@/lib/route";
import { agentTrace, graphTrace } from "@/lib/trace-tree";

const GRAPH_RUN_CONFLICT = "GraphRunConflict";

interface Props { client: BeavoryClient; store: ChatStore; agents: readonly AgentInfo[]; locked: boolean; filter: TraceFilter | undefined; show: (route: Route) => void }

/** Every run on the server, of all chats, newest first. */
export function TracesPage({ client, store, agents, locked, filter, show }: Props) {
  const [kind, setKind] = useState<Kind>(filter?.kind === "graphs" ? "graphs" : "agents"), [owner, setOwner] = useState(ALL), [status, setStatus] = useState<Status>(STATUSES.find(status => status === filter?.status) ?? ALL), [period, setPeriod] = useState<Period>(filter?.period && filter.period in PERIODS ? filter.period as Period : "Any time");
  const [limit, setLimit] = useState(RUNS_PER_PAGE), [picked, setPicked] = useState<Row | null>(null);
  const stored = useMemo(() => agents.filter(agent => agent.links.sessions !== undefined), [agents]);
  const { value: graphs, problem: graphsProblem } = usePolled(useCallback(() => client.listGraphs(), [client]));
  // Compared as text: each read of the graphs is a new list, which must not start the runs again.
  const ownerIds = JSON.stringify((kind === "agents" ? stored : graphs)?.map(({ id }) => id) ?? null), owners = useMemo(() => JSON.parse(ownerIds) as string[] | null, [ownerIds]);
  const read = useCallback(() => {
    return listRuns(client, kind, (owners ?? []).filter(id => owner === ALL || id === owner), { status, since: sinceOf(period), limit });
  }, [client, kind, owners, owner, status, period, limit]);
  const { value: runs, problem, refresh } = usePolled(read), texts = useRunTexts(store, agents, runs?.rows);
  // Newer runs or a filter may push it out of the list while somebody reads it; what it does now is unknown then.
  const listed = runs?.rows.find(({ key }) => key === picked?.key), row = listed ?? picked, agent = agents.find(({ id }) => id === row?.owner);
  // A new list starts at its first page.
  const choose = <T,>(set: (value: T) => void) => (value: T) => { set(value); setLimit(RUNS_PER_PAGE); setPicked(null); };
  return (
    <Split title="Trace" locked={locked} onClose={() => setPicked(null)} details={!row ? null : (
      <div key={row.key} className="flex h-full min-h-0 flex-col">
        {listed?.status === CUT_OFF && <Continue onContinue={async () => {
          await ("runId" in row.run ? startGraph(client, row.run, { recover: { runId: row.run.runId } }) : store.recover(agent!, row.run));
          await refresh();
        }} />}
        {"runId" in row.run ? <GraphTrace client={client} run={row.run} show={show} /> : <AgentTrace client={client} store={store} agent={agent!} run={row.run} show={show} />}
      </div>
    )}>
      <div className="flex flex-wrap items-center gap-2">
        <Tabs value={kind} onValueChange={value => { choose(setKind)(value as Kind); setOwner(ALL); }}><TabsList><TabsTrigger value="agents" className="px-3">Agents</TabsTrigger><TabsTrigger value="graphs" className="px-3">Graphs</TabsTrigger></TabsList></Tabs>
        <Choice label={kind === "agents" ? "Agent" : "Graph"} value={owner} onChange={choose(setOwner)} options={[[ALL, kind === "agents" ? "All agents" : "All graphs"], ...(owners ?? []).map(id => [id, id] as const)]} />
        <Choice label="Status" value={status} onChange={value => choose(setStatus)(value as Status)} options={[[ALL, "Any status"], ...STATUSES.map(value => [value, value === WAITING ? "waiting for a person" : value] as const)]} />
        <Choice label="Time" value={period} onChange={value => choose(setPeriod)(value as Period)} options={Object.keys(PERIODS).map(value => [value, value] as const)} />
      </div>
      {(problem || (kind === "graphs" && graphsProblem)) && <p role="alert" className="text-destructive">{problem || graphsProblem}</p>}
      {kind === "agents" && <NotStored agents={agents} />}
      {owners && runs && runs.rows.length === 0 && <p className="text-muted-foreground">{kind === "graphs" && owners.length === 0 ? "This server has no graphs." : "No runs."}</p>}
      {runs && runs.rows.length > 0 && (
        <RunTable rows={runs.rows} picked={picked?.key} onPick={setPicked} texts={texts} />
      )}
      {runs?.more && <Button variant="outline" size="sm" className="self-center" onClick={() => setLimit(limit + RUNS_PER_PAGE)}>Show more</Button>}
    </Split>
  );
}

function Continue({ onContinue }: { onContinue: () => Promise<void> }) {
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState("");
  const run = async () => {
    setBusy(true); setProblem("");
    try { await onContinue(); } catch (error) { const { code, message } = errorOf(error); setProblem(code === GRAPH_RUN_CONFLICT ? "Someone else continued this run, or it ended." : message); } finally { setBusy(false); }
  };
  return (
    <div role="region" aria-label="Cut off" className="flex flex-col gap-2 border-b bg-muted/50 p-3 text-sm">
      <p>The server stopped during this run. Finished steps do not run again. A tool that was cut off runs again only if it can recover.</p>
      {problem && <p role="alert" className="text-destructive">{problem}</p>}
      <Button size="sm" className="self-start" disabled={busy} onClick={() => void run()}>Continue</Button>
    </div>
  );
}

function AgentTrace({ client, store, agent, run, show }: { client: BeavoryClient; store: ChatStore; agent: AgentInfo; run: ListedStreamData; show: Props["show"] }) {
  const { id, threadId } = run, [picked, setPicked] = useState<string | null>(null);
  const { value, problem } = usePolled(useCallback(() => store.read(agent, threadId, readRuns).then(runs => runs.find(({ stream }) => stream.id === id) ?? null), [store, agent, threadId, id]));
  return (
    <Trace problem={problem} open="Open the chat" onOpen={() => show({ page: "agents", agentId: agent.id, threadId })} actions={<RunScores client={client} agentId={agent.id} streamId={id} show={show} />}>
      {value && <TraceView root={agentTrace(value)} picked={picked} onPick={setPicked} thread={read => store.read(agent, threadId, read)} />}
    </Trace>
  );
}

function GraphTrace({ client, run: { graphId, runId }, show }: { client: BeavoryClient; run: GraphRunData; show: Props["show"] }) {
  const [picked, setPicked] = useState<string | null>(null);
  const { value, problem } = usePolled(useCallback(async () => {
    const stored = client.getGraph(graphId).runs.get(runId), [run, steps, agents] = await Promise.all([stored.info(), readAll(options => stored.steps(options)), readAll(options => stored.agents(options))]);
    return graphTrace(graphId, storedProgress(run, steps, agents), run);
  }, [client, graphId, runId]));
  return <Trace problem={problem} open="Open the graph" onOpen={() => show({ page: "graphs", graphId, runId })}>{value && <TraceView root={value} picked={picked} onPick={setPicked} action={item => <OwnRuns item={item} show={show} />} />}</Trace>;
}

function Trace({ problem, open, onOpen, actions, children }: { problem: string; open: string; onOpen: () => void; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2"><Button variant="outline" size="xs" onClick={onOpen}>{open}</Button>{actions}{problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}</div>
      <div className="min-h-0 flex-1">{children}</div>
    </>
  );
}
