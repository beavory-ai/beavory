import { useCallback, useMemo, useState } from "react";
import type { AgentInfo, BeavoryClient, GraphRunData, ListedStreamData, Page } from "@beavory/client";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Json } from "@/features/chat/code";
import { SELECT_CLASS } from "@/features/chat/json-form-fields";
import { FAILED, readRuns, RunView } from "@/features/inspector/run-panel";
import { NotStored } from "@/features/system/not-stored";
import { Split } from "@/features/system/split";
import { usePolled } from "@/hooks/use-polled";
import { errorOf, type ChatStore } from "@/lib/chat-store";
import { duration, time, tokens } from "@/lib/format";
import { keyOf, startGraph } from "@/lib/graph-run";
import { readAll } from "@/lib/read-all";
import { CUT_OFF, graphStatusOf, PERIODS, readNewest, RUNS_PER_PAGE, statusOf, type Period } from "@/lib/runs";

const ALL = "";
const WAITING = "suspended", GRAPH_RUN_CONFLICT = "GraphRunConflict";
const STATUSES = ["running", CUT_OFF, WAITING, "completed", "stopped", "failed", "cancelled"] as const;
type Status = (typeof STATUSES)[number] | typeof ALL;
type Kind = "agents" | "graphs";

interface Row { key: string; owner: string; status: string; startedAt: string; durationMs: number | null; tokens: number | null; run: ListedStreamData | GraphRunData }
interface Props { client: BeavoryClient; store: ChatStore; agents: readonly AgentInfo[]; locked: boolean; onChat: (agentId: string, threadId: string) => void }

/** Every run on the server, of all chats, newest first. */
export function TracesPage({ client, store, agents, locked, onChat }: Props) {
  const [kind, setKind] = useState<Kind>("agents"), [owner, setOwner] = useState(ALL), [status, setStatus] = useState<Status>(ALL), [period, setPeriod] = useState<Period>("Any time");
  const [limit, setLimit] = useState(RUNS_PER_PAGE), [picked, setPicked] = useState<Row | null>(null);
  const stored = useMemo(() => agents.filter(agent => agent.links.sessions !== undefined), [agents]);
  const { value: graphs, problem: graphsProblem } = usePolled(useCallback(() => client.listGraphs(), [client]));
  // Compared as text: each read of the graphs is a new list, which must not start the runs again.
  const ownerIds = JSON.stringify((kind === "agents" ? stored : graphs)?.map(({ id }) => id) ?? null), owners = useMemo(() => JSON.parse(ownerIds) as string[] | null, [ownerIds]);
  const read = useCallback(async () => {
    const since = PERIODS[period] === null ? null : Date.now() - PERIODS[period];
    const list = async (id: string): Promise<{ rows: Row[]; more: boolean }[]> => kind === "agents"
      ? Promise.all(storedStatuses(status, "interrupted").map(async asked => {
        const { items, more } = await readNewest(async options => only(await client.getAgent(id).listStreams({ ...options, status: asked as ListedStreamData["status"] | undefined }), run => status === ALL || statusOf(run) === status), run => run.startedAt, limit, since);
        return { more, rows: items.map(run => ({ key: run.id, owner: id, status: statusOf(run), startedAt: run.startedAt, durationMs: run.durationMs, tokens: run.directUsage.metrics.totalTokens.knownTotal, run })) };
      }))
      : [await readNewest(async options => only(await client.getGraph(id).runs.list({ ...options, status: storedStatuses(status)[0] as GraphRunData["status"] | undefined }), run => status === ALL || graphStatusOf(run) === status), run => run.createdAt, limit, since)]
        .map(({ items, more }) => ({ more, rows: items.map(run => ({ key: keyOf(run), owner: id, status: graphStatusOf(run), startedAt: run.createdAt, durationMs: endedAfter(run), tokens: null, run })) }));
    const lists = (await Promise.all((owners ?? []).filter(id => owner === ALL || id === owner).map(list))).flat();
    const rows = lists.flatMap(list => list.rows).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return {
      rows: rows.slice(0, limit),
      more: rows.length > limit || lists.some(list => list.more),
    };
  }, [client, kind, owners, owner, status, period, limit]);
  const { value: runs, problem, refresh } = usePolled(read);
  // Newer runs or a filter may push it out of the list while somebody reads it; what it does now is unknown then.
  const listed = runs?.rows.find(({ key }) => key === picked?.key), row = listed ?? picked, agent = agents.find(({ id }) => id === row?.owner);
  // A new list starts at its first page.
  const choose = <T,>(set: (value: T) => void) => (value: T) => { set(value); setLimit(RUNS_PER_PAGE); setPicked(null); };
  const tokensShown = kind === "agents";
  return (
    <Split title="Trace" locked={locked} onClose={() => setPicked(null)} details={!row ? null : (
      <div key={row.key} className="flex flex-col gap-3">
        {listed?.status === CUT_OFF && <Continue onContinue={async () => {
          await ("runId" in row.run ? startGraph(client, row.run, { recover: { runId: row.run.runId } }) : store.recover(agent!, row.run));
          await refresh();
        }} />}
        {"runId" in row.run ? <GraphTrace client={client} run={row.run} /> : <AgentTrace store={store} agent={agent!} run={row.run} onChat={onChat} />}
      </div>
    )}>
      <div className="flex flex-wrap items-center gap-2">
        <Tabs value={kind} onValueChange={value => { choose(setKind)(value as Kind); setOwner(ALL); }}><TabsList><TabsTrigger value="agents" className="px-3">Agents</TabsTrigger><TabsTrigger value="graphs" className="px-3">Graphs</TabsTrigger></TabsList></Tabs>
        <Filter label={kind === "agents" ? "Agent" : "Graph"} value={owner} onChange={choose(setOwner)} options={[[ALL, kind === "agents" ? "All agents" : "All graphs"], ...(owners ?? []).map(id => [id, id] as const)]} />
        <Filter label="Status" value={status} onChange={value => choose(setStatus)(value as Status)} options={[[ALL, "Any status"], ...STATUSES.map(value => [value, value === WAITING ? "waiting for a person" : value] as const)]} />
        <Filter label="Time" value={period} onChange={value => choose(setPeriod)(value as Period)} options={Object.keys(PERIODS).map(value => [value, value] as const)} />
      </div>
      {(problem || (kind === "graphs" && graphsProblem)) && <p role="alert" className="text-destructive">{problem || graphsProblem}</p>}
      {kind === "agents" && <NotStored agents={agents} />}
      {owners && runs && runs.rows.length === 0 && <p className="text-muted-foreground">{kind === "graphs" && owners.length === 0 ? "This server has no graphs." : "No runs."}</p>}
      {runs && runs.rows.length > 0 && (
        <div className="min-w-0 rounded-md border">
          <Table>
            <TableHeader><TableRow><TableHead>Status</TableHead><TableHead>{kind === "agents" ? "Agent" : "Graph"}</TableHead><TableHead>Started</TableHead><TableHead className="text-right">Time</TableHead>{tokensShown && <TableHead className="text-right">Tokens</TableHead>}</TableRow></TableHeader>
            <TableBody>
              {runs.rows.map(run => {
                const { key, owner, status, startedAt, durationMs, tokens: used } = run;
                return (
                  <TableRow key={key} data-state={key === picked?.key ? "selected" : undefined} className="cursor-pointer" onClick={() => setPicked(run)}>
                    <TableCell><button type="button" aria-expanded={key === picked?.key} className={"rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50 " + (FAILED.has(status) || status === CUT_OFF ? "text-destructive" : "")}>{status === WAITING ? "waiting" : status}</button></TableCell>
                    <TableCell className="max-w-48 truncate">{owner}</TableCell>
                    <TableCell>{time(startedAt)}</TableCell>
                    <TableCell className="text-right tabular-nums">{duration(durationMs) || "–"}</TableCell>
                    {tokensShown && <TableCell className="text-right tabular-nums">{tokens(used) || "–"}</TableCell>}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
      {runs?.more && <Button variant="outline" size="sm" className="self-center" onClick={() => setLimit(limit + RUNS_PER_PAGE)}>Show more</Button>}
    </Split>
  );
}

/** What storage calls a status: whether a run that is open there runs or was cut off depends on who holds it. */
const storedStatuses = (status: Status, ...open: string[]): (string | undefined)[] => status === ALL ? [undefined] : status === CUT_OFF || status === "running" ? ["running", ...open] : [status];
const endedAfter = ({ status, createdAt, updatedAt }: GraphRunData): number | null => status === "running" || status === "suspended" ? null : Date.parse(updatedAt) - Date.parse(createdAt);

function only<T>(page: Page<T>, keep: (item: T) => boolean): Page<T> { return { ...page, items: page.items.filter(keep) }; }

function Filter({ label, value, options, onChange }: { label: string; value: string; options: readonly (readonly [value: string, text: string])[]; onChange: (value: string) => void }) {
  return <select aria-label={label} className={SELECT_CLASS + " w-auto max-w-52"} value={value} onChange={event => onChange(event.target.value)}>{options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select>;
}

function Continue({ onContinue }: { onContinue: () => Promise<void> }) {
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState("");
  const run = async () => {
    setBusy(true); setProblem("");
    try { await onContinue(); } catch (error) { const { code, message } = errorOf(error); setProblem(code === GRAPH_RUN_CONFLICT ? "Someone else continued this run, or it ended." : message); } finally { setBusy(false); }
  };
  return (
    <div role="region" aria-label="Cut off" className="flex flex-col gap-2 rounded-md border p-3 text-sm">
      <p>The server stopped during this run. Finished steps do not run again. A tool that was cut off runs again only if it can recover.</p>
      {problem && <p role="alert" className="text-destructive">{problem}</p>}
      <Button size="sm" className="self-start" disabled={busy} onClick={() => void run()}>Continue</Button>
    </div>
  );
}

function AgentTrace({ store, agent, run, onChat }: { store: ChatStore; agent: AgentInfo; run: ListedStreamData; onChat: Props["onChat"] }) {
  const { id, threadId } = run;
  const { value, problem } = usePolled(useCallback(() => store.read(agent, threadId, readRuns).then(runs => runs.find(({ stream }) => stream.id === id) ?? null), [store, agent, threadId, id]));
  return (
    <>
      {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
      {value && <RunView run={value} />}
      <Button variant="outline" size="sm" className="self-start" onClick={() => onChat(agent.id, threadId)}>Open the chat</Button>
    </>
  );
}

function GraphTrace({ client, run: { graphId, runId } }: { client: BeavoryClient; run: GraphRunData }) {
  const { value, problem } = usePolled(useCallback(async () => {
    const stored = client.getGraph(graphId).runs.get(runId);
    const [run, steps] = await Promise.all([stored.info(), readAll(options => stored.steps(options))]);
    return { run, steps };
  }, [client, graphId, runId]));
  if (!value) return problem ? <p role="alert" className="text-sm text-destructive">{problem}</p> : null;
  const { run, steps } = value, status = graphStatusOf(run);
  return (
    <div className="flex min-w-0 flex-col gap-3 text-sm">
      <p>{status === WAITING ? "waiting" : status}{run.reason && `: ${run.reason}`}</p>
      {run.error && <p className="wrap-anywhere text-destructive"><code>{run.error.code}</code> {run.error.message}</p>}
      {problem && <p role="alert" className="text-destructive">{problem}</p>}
      <Json title="Input" value={run.input} />
      {steps.map(({ index, nodes, updates }) => <Json key={index} title={`Step ${index + 1}: ${nodes.join(", ")}`} value={updates} />)}
      {run.state && <Json title="State" value={run.state} />}
    </div>
  );
}
