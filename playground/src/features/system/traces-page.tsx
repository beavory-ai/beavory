import { useCallback, useMemo, useState } from "react";
import type { AgentInfo, BeavoryClient, GraphRunData, ListedStreamData, ThreadClient } from "@beavory/client";
import { ActivityIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Choice } from "@/components/choice";
import { Button } from "@/components/ui/button";
import { readRuns } from "@/features/inspector/run-panel";
import { RunScores } from "@/features/evals/run-scores";
import { OwnRuns } from "@/features/graphs/own-runs";
import { TraceView } from "@/features/inspector/trace-view";
import { Continue, continueRun } from "@/features/system/continue";
import { NotStored } from "@/features/system/not-stored";
import { RunTable } from "@/features/system/run-table";
import { Split } from "@/features/system/split";
import { useChatReads } from "@/hooks/use-chat-reads";
import { useRunTexts } from "@/hooks/use-run-texts";
import { usePolled } from "@/hooks/use-polled";
import { callRows, chatRows, chatTotals, type ChatCalls, type ChatTotals } from "@/lib/chat-rows";
import type { ChatStore } from "@/lib/chat-store";
import { storedProgress } from "@/lib/graph-progress";
import { readAll } from "@/lib/read-all";
import { ALL, listRuns, STATUSES, WAITING, type Kind, type Row, type Status } from "@/lib/run-list";
import { CUT_OFF, PERIODS, RUNS_PER_PAGE, sinceOf, type Period } from "@/lib/runs";
import type { Route, TraceFilter } from "@/lib/route";
import { CHAT, chatTrace, findItem, graphTrace } from "@/lib/trace-tree";


interface Props { client: BeavoryClient; store: ChatStore; agents: readonly AgentInfo[]; locked: boolean; filter: TraceFilter | undefined; show: (route: Route) => void }

const VIEWS = { chats: "Threads", agents: "Turns", calls: "Model calls", graphs: "Graphs" } as const;
type View = keyof typeof VIEWS;
const NO_ROWS: readonly Row[] = [];
async function readTotals(thread: ThreadClient): Promise<ChatTotals> { const [streams, { state }] = await Promise.all([readAll(options => thread.listStreams(options)), thread.snapshot()]); return chatTotals(streams, state.messages); }
async function readCalls(thread: ThreadClient): Promise<ChatCalls> { const [attempts, { state }] = await Promise.all([readAll(options => thread.listModelAttempts(options)), thread.snapshot()]); return { attempts, messages: state.messages }; }

/** Every run on the server, of all chats, newest first: by thread, each turn alone, or by model call. */
export function TracesPage({ client, store, agents, locked, filter, show }: Props) {
  const [view, setView] = useState<View>(filter?.kind === "graphs" || filter?.kind === "agents" ? filter.kind : "chats"), kind: Kind = view === "graphs" ? view : "agents", [owner, setOwner] = useState(ALL), [model, setModel] = useState(ALL), [status, setStatus] = useState<Status>(STATUSES.find(status => status === filter?.status) ?? ALL), [period, setPeriod] = useState<Period>(filter?.period && filter.period in PERIODS ? filter.period as Period : "Any time");
  const [limit, setLimit] = useState(RUNS_PER_PAGE), [picked, setPicked] = useState<Row | null>(null);
  const stored = useMemo(() => agents.filter(agent => agent.links.sessions !== undefined), [agents]);
  const { value: graphs, problem: graphsProblem } = usePolled(useCallback(() => client.listGraphs(), [client]));
  // Compared as text: each read of the graphs is a new list, which must not start the runs again.
  const ownerIds = JSON.stringify((kind === "agents" ? stored : graphs)?.map(({ id }) => id) ?? null), owners = useMemo(() => JSON.parse(ownerIds) as string[] | null, [ownerIds]);
  const read = useCallback(() => {
    return listRuns(client, kind, (owners ?? []).filter(id => owner === ALL || id === owner), { status, since: sinceOf(period), limit });
  }, [client, kind, owners, owner, status, period, limit]);
  const { value: runs, problem, refresh } = usePolled(read), byRun = view === "agents" || view === "graphs" ? runs?.rows ?? NO_ROWS : NO_ROWS, runTexts = useRunTexts(store, agents, byRun);
  const chats = useMemo(() => view === "chats" || view === "calls" ? chatRows(runs?.rows ?? []) : NO_ROWS, [view, runs]);
  const totals = useChatReads(store, agents, view === "chats" ? chats : NO_ROWS, readTotals), reads = useChatReads(store, agents, view === "calls" ? chats : NO_ROWS, readCalls);
  const calls = useMemo(() => view === "calls" ? callRows(runs?.rows ?? [], reads) : [], [view, runs, reads]), models = [...new Set(calls.map(({ row }) => row.owner))], shownCalls = calls.filter(({ row }) => model === ALL || row.owner === model);
  const rows = view === "chats" ? chats.map(row => ({ ...row, ...totals.get(row.key) })) : view === "calls" ? shownCalls.map(({ row }) => row) : byRun;
  const texts = view === "chats" ? new Map([...totals].map(([key, { texts }]) => [key, texts])) : view === "calls" ? new Map(shownCalls.map(({ row, texts }) => [row.key, texts])) : runTexts;
  // Newer runs or a filter may push it out of the list while somebody reads it; what it does now is unknown then.
  const listed = rows.find(({ key }) => key === picked?.key), row = listed ?? picked, agent = agents.find(({ id }) => row && "agentId" in row.run && id === row.run.agentId);
  // A new list starts at its first page.
  const choose = <T,>(set: (value: T) => void) => (value: T) => { set(value); setLimit(RUNS_PER_PAGE); setPicked(null); };
  const showThreads = (agentId: string) => { choose(setView)("chats"); setOwner(agentId); setStatus(ALL); setPeriod("Any time"); };
  return (
    <Split id="traces" title="Trace" locked={locked} onClose={() => setPicked(null)} details={!row ? null : (
      <div key={row.key} className="flex h-full min-h-0 flex-col">
        {listed?.status === CUT_OFF && <div role="region" aria-label="Cut off" className="border-b bg-muted/50 p-3 text-sm"><Continue onContinue={async () => { await continueRun(client, store, agents, row); await refresh(); }} /></div>}
        {"runId" in row.run ? <GraphTrace client={client} run={row.run} show={show} /> : <AgentTrace client={client} store={store} agent={agent!} run={row.run} start={view === "chats" ? null : row.key} up={() => showThreads(agent!.id)} show={show} />}
      </div>
    )}>
      <div className="flex flex-wrap items-center gap-2">
        <Choice label="List" value={view} onChange={value => { choose(setView)(value as View); if ((value === "graphs") !== (view === "graphs")) setOwner(ALL); }} options={Object.entries(VIEWS)} />
        <Choice label={kind === "agents" ? "Agent" : "Graph"} value={owner} onChange={choose(setOwner)} options={[[ALL, kind === "agents" ? "All agents" : "All graphs"], ...(owners ?? []).map(id => [id, id] as const)]} />
        {view === "calls" && <Choice label="Model" className="max-w-64" value={model} onChange={value => { setModel(value); setPicked(null); }} options={[[ALL, "All models"], ...models.map(id => [id, id] as const)]} />}
        <Choice label="Status" value={status} onChange={value => choose(setStatus)(value as Status)} options={[[ALL, "Any status"], ...STATUSES.map(value => [value, value === WAITING ? "waiting for a person" : value] as const)]} />
        <Choice label="Time" value={period} onChange={value => choose(setPeriod)(value as Period)} options={Object.keys(PERIODS).map(value => [value, value] as const)} />
      </div>
      {(problem || (kind === "graphs" && graphsProblem)) && <p role="alert" className="text-destructive">{problem || graphsProblem}</p>}
      {kind === "agents" && <NotStored agents={agents} />}
      {owners && runs && runs.rows.length === 0 && <EmptyState icon={ActivityIcon} title={kind === "graphs" && owners.length === 0 ? "This server has no graphs" : "No runs"} />}
      {runs && runs.rows.length > 0 && (
        <RunTable rows={rows} picked={picked?.key} onPick={setPicked} texts={texts} />
      )}
      {runs?.more && <Button variant="outline" size="sm" className="self-center" onClick={() => setLimit(limit + RUNS_PER_PAGE)}>Show more</Button>}
    </Split>
  );
}

/** The chat of `run`, at the step `start`; without one at all of it, or at its only run. */
function AgentTrace({ client, store, agent, run, start, up, show }: { client: BeavoryClient; store: ChatStore; agent: AgentInfo; run: ListedStreamData; start: string | null; up: () => void; show: Props["show"] }) {
  const { id, threadId } = run, [picked, setPicked] = useState<string | null>(null);
  const { value, problem } = usePolled(useCallback(() => store.read(agent, threadId, readRuns), [store, agent, threadId]));
  const root = useMemo(() => value && chatTrace(value.runs, value.name), [value]), at = picked ?? start ?? (root && root.children.length > 1 ? CHAT : id);
  // Scores are for one run: the one that the picked step is in.
  const shown = root?.children.find(child => findItem(child, item => item.id === at))?.id ?? (at === CHAT ? null : id);
  return (
    <Trace problem={problem} open="Open the chat" onOpen={() => show({ page: "agents", agentId: agent.id, threadId })} actions={shown && <RunScores key={shown} client={client} agentId={agent.id} streamId={shown} show={show} />}>
      {root && <TraceView root={root} part={start === null ? undefined : id} picked={at} onPick={setPicked} up={{ name: agent.id, open: up }} turn={0} thread={read => store.read(agent, threadId, read)} />}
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
