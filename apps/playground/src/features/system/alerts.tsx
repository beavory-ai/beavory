import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentInfo, BeavoryClient, GraphRunData, InterruptData, JsonValue, ListedStreamData } from "@beavory/client";
import { Bar } from "@/components/bar";
import { Hero } from "@/components/hero";
import { StatusIcon } from "@/components/marks";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Approval, type AskingTool, type Question } from "@/features/chat/approval";
import { experimentStatus } from "@/features/evals/experiments-table";
import { Continue, continueRun } from "@/features/system/continue";
import { Split } from "@/features/system/split";
import { usePolled } from "@/hooks/use-polled";
import { useScorers } from "@/hooks/use-scorers";
import { errorOf, type ChatStore } from "@/lib/chat-store";
import { listExperiments, stateOf } from "@/lib/datasets";
import { time } from "@/lib/format";
import { answerGraph, GIVEN, keyOf } from "@/lib/graph-run";
import { newsOf, savedSeen, saveSeen, seenKey, unseen } from "@/lib/news";
import { describeForm, type FormValues } from "@/lib/json-form";
import { lineOf } from "@/lib/pretty";
import { readAll } from "@/lib/read-all";
import type { Route } from "@/lib/route";
import { endOf, listRuns, newestFirst, runRoute } from "@/lib/run-list";
import { CUT_OFF, RUNS_PER_PAGE } from "@/lib/runs";

const SUSPENDED = "suspended";
/** It asks every agent and graph, on every page. */
const POLL_MS = 10_000;
/** What ended stays for a day. What is open stays for a week after its start, and then only in Traces and Experiments. */
const DAY_MS = 86_400_000, OPEN_MS = 7 * DAY_MS, MAX_SEEN = 500, RUNS_EVERY_MS = 30_000, EVALS_EVERY_MS = 60_000, MAX_OF_EVALS = 20;
/** How much waits; `more` when there is still more. */
export interface AlertCount { count: number; more: boolean; failed: boolean }
const isLate = (at: string): boolean => Date.parse(at) > Date.now() - DAY_MS;
/** One agent or graph that cannot be read does not hide the others, and keeps what it answered `before`. */
async function settle<T>(before: Map<string, unknown>, reads: [key: string, read: Promise<T>][]): Promise<{ values: T[]; problem: string }> {
  let problem = "";
  const values = await Promise.all(reads.map(async ([key, read]) => {
    try { const value = await read; before.set(key, value); return [value]; }
    catch (error) { problem ||= errorOf(error).message; return before.has(key) ? [before.get(key) as T] : []; }
  }));
  return { values: values.flat(), problem };
}

interface Waiting { key: string; from: string; since: string; asker: "agent" | "graph"; question: Question; tool: AskingTool | null; route: Route; answer: (value: JsonValue) => Promise<void> }
interface Props { client: BeavoryClient; store: ChatStore; agents: readonly AgentInfo[]; locked: boolean; open: boolean; onCount: (count: AlertCount) => void; show: (route: Route) => void }

/** The page of all that waits for a person, to take care of in one place, and what happened lately, from every agent, graph and experiment. It reads on every page, for the number in the menu. */
export function Alerts({ client, store, agents, locked, open, onCount, show }: Props) {
  const before = useRef(new Map<string, unknown>());
  // Kept over reads: the tool of a question never changes.
  const tools = useRef(new Map<string, AskingTool | null>());
  // Compared as text: a new connection gives a new list of the same agents, which must not drop what somebody is writing here.
  const ids = JSON.stringify(agents.filter(agent => agent.links.sessions !== undefined).map(({ id }) => id)), stored = useMemo(() => agents.filter(agent => agent.links.sessions !== undefined), [ids]);
  const read = useCallback(async () => {
    const ofRun = (agent: AgentInfo, run: ListedStreamData) => store.read(agent, run.threadId, async thread => {
      const interrupts = (await readAll(options => thread.listInterrupts({ ...options, status: "pending" }))).filter(({ streamId }) => streamId === run.id);
      if (interrupts.some(({ id }) => !tools.current.has(id))) {
        const calls = await readAll(options => thread.listToolExecutions(options));
        for (const interrupt of interrupts) tools.current.set(interrupt.id, calls.find(({ id }) => id === toolOf(interrupt)) ?? null);
      }
      return interrupts.map((interrupt): Waiting => ({
        key: interrupt.id, from: agent.id, since: interrupt.createdAt, asker: "agent", question: interrupt, tool: tools.current.get(interrupt.id) ?? null,
        route: { page: "agents", agentId: agent.id, threadId: run.threadId }, answer: value => store.answer(agent, run.scope, interrupt, value),
      }));
    });
    const ofGraph = (run: GraphRunData) => run.interrupts.map((interrupt): Waiting => ({
      key: keyOf(run, interrupt.id), from: `${run.graphId}, ${interrupt.node}`, since: run.updatedAt, asker: "graph", tool: null,
      question: { kind: "decision", payload: interrupt.payload, responseJsonSchema: interrupt.responseJsonSchema, actionRef: null },
      route: { page: "graphs", graphId: run.graphId, runId: run.runId }, answer: value => answerGraph(client, GIVEN, run, interrupt.id, value),
    }));
    // Both lists have the newest first, and who waits longest must not be left out.
    const { values: lists, problem } = await settle(before.current, [
      ...stored.map((agent): [string, Promise<{ more: boolean; items: Waiting[] }>] => [`waiting agent ${agent.id}`, (async () => {
        const runs = (await readAll(options => client.getAgent(agent.id).listStreams({ ...options, status: SUSPENDED }))).toReversed();
        return { more: runs.length > RUNS_PER_PAGE, items: (await Promise.all(runs.slice(0, RUNS_PER_PAGE).map(run => ofRun(agent, run)))).flat() };
      })()]),
      ...(await client.listGraphs()).map(({ id }): [string, Promise<{ more: boolean; items: Waiting[] }>] => [`waiting graph ${id}`, (async () => {
        const runs = (await readAll(options => client.getGraph(id).runs.list({ ...options, status: SUSPENDED }))).toReversed();
        return { more: runs.length > RUNS_PER_PAGE, items: runs.slice(0, RUNS_PER_PAGE).flatMap(ofGraph) };
      })()]),
    ]);
    return { items: lists.flatMap(({ items }) => items).sort((a, b) => a.since.localeCompare(b.since)), more: lists.some(({ more }) => more), problem };
  }, [client, store, stored]);
  const { value, problem, refresh } = usePolled(read, POLL_MS), waiting = value?.items.filter(({ key }) => !GIVEN.has(key)) ?? [];
  const { value: ended, problem: endedProblem, refresh: refreshEnded } = usePolled(useCallback(async () => {
    const options = { since: Date.now() - OPEN_MS, limit: RUNS_PER_PAGE }, graphs = await client.listGraphs();
    const list = (status: typeof CUT_OFF | "failed") => settle(before.current, ([["agents", stored], ["graphs", graphs]] as const).flatMap(([kind, owners]) => owners.map(({ id }): [string, ReturnType<typeof listRuns>] => [`${status} ${kind} ${id}`, listRuns(client, kind, [id], { ...options, status })])));
    const [cutOff, failed] = await Promise.all([list(CUT_OFF), list("failed")]);
    return {
      cutOff: newestFirst(cutOff.values.flatMap(({ rows }) => rows)), failed: failed.values.flatMap(({ rows }) => rows).filter(row => isLate(endOf(row))),
      more: cutOff.values.some(({ more }) => more), problem: cutOff.problem || failed.problem,
    };
  }, [client, stored]), RUNS_EVERY_MS);
  const { value: found, problem: scorersProblem } = useScorers(client), hasEvals = found && found.scorers !== null;
  const { value: evals, problem: evalsProblem, refresh: refreshEvals } = usePolled(useCallback(async () => {
    if (hasEvals === null) return null;
    if (!hasEvals) return { experiments: [], feedback: [], more: false, problem: "" };
    const [list, disliked] = await Promise.all([
      readAll(options => client.evals.datasets.list(options)).then(datasets => listExperiments(client, datasets.map(({ id }) => id), MAX_OF_EVALS)),
      settle(before.current, stored.map(({ id }) => [`disliked ${id}`, client.evals.monitor.scores({ agentId: id, scorer: null, passed: false, limit: MAX_OF_EVALS })])),
    ]);
    const experiments = list.items.filter(({ createdAt }) => Date.parse(createdAt) > Date.now() - OPEN_MS);
    return { experiments, feedback: disliked.values.flatMap(({ items }) => items).filter(({ createdAt }) => isLate(createdAt)), more: list.more && experiments.length === MAX_OF_EVALS, problem: disliked.problem };
  }, [client, stored, hasEvals]), EVALS_EVERY_MS);
  const cutOff = ended?.cutOff ?? [], experiments = evals?.experiments.filter(experiment => ["waiting", CUT_OFF].includes(stateOf(experiment))) ?? [], toDo = waiting.length + cutOff.length + experiments.length;
  const [seen, setSeen] = useState(savedSeen), news = newsOf({ failed: ended?.failed ?? [], experiments: evals?.experiments.filter(({ endedAt }) => endedAt !== null && isLate(endedAt)) ?? [], feedback: evals?.feedback ?? [] }), fresh = new Set(unseen(news, seen));
  const problems = problem || value?.problem || endedProblem || ended?.problem || scorersProblem || evalsProblem || evals?.problem || "";
  const count = toDo + fresh.size, more = Boolean(value?.more || ended?.more || evals?.more), failed = problems !== "";
  useEffect(() => onCount({ count, more, failed }), [count, more, failed, onCount]);
  // What was taken care of on another page is not told again.
  useEffect(() => { if (open) void Promise.all([refresh(), refreshEnded(), refreshEvals()]); }, [open, refresh, refreshEnded, refreshEvals]);
  /** They count as seen once somebody leaves the page. */
  const look = useRef(() => { });
  useEffect(() => { look.current = () => { if (fresh.size) { const all = [...seen, ...[...fresh].map(seenKey)].slice(-MAX_SEEN); saveSeen(all); setSeen(all); } }; });
  useEffect(() => open ? () => look.current() : undefined, [open]);
  // Here and not in the list, which is only there while the page is open: coming back shows the same one, with what was written in it.
  const [picked, setPicked] = useState<string | null>(null), [refused, setRefused] = useState<Entry | null>(null), drafts = useRef(new Map<string, FormValues>());
  if (!open) return null;
  const entries: Entry[] = [
    ...waiting.map(({ key, from, since, asker, question, tool, route, answer }): Entry => {
      const entry: Entry = {
        key, status: "waiting", what: describeForm(question.responseJsonSchema).kind === "confirm" ? "Approval" : "Question", name: from, detail: tool ? `${tool.toolName} ${lineOf(tool.arguments)}` : lineOf(question.payload), at: since, open: "Open the run", route,
        body: <Approval interrupt={question} tools={tool ? [tool] : []} asker={asker} draft={drafts.current.get(key)} onDraft={values => drafts.current.set(key, values)} onAnswer={async value => {
          // One that is refused leaves the list, and its reason must stay to read.
          try { await answer(value); } catch (error) { setRefused(entry); throw error; }
          drafts.current.delete(key); setRefused(null);
          await refresh();
        }} />,
      };
      return entry;
    }),
    ...cutOff.map((row): Entry => ({
      key: row.key, status: CUT_OFF, what: "Run cut off", name: row.owner, detail: "The server stopped during this run", at: row.startedAt, open: "Open the run", route: runRoute(row),
      body: <Continue onContinue={async () => { await continueRun(client, store, agents, row); await refreshEnded(); }} />,
    })),
    ...experiments.map((experiment): Entry => ({
      key: experiment.id, status: stateOf(experiment), what: stateOf(experiment) === CUT_OFF ? "Experiment cut off" : "Experiment waits", name: experiment.datasetId, detail: experimentStatus(experiment), at: experiment.createdAt, open: "Open the experiment",
      route: { page: "experiments", datasetId: null, agentId: null, experimentId: experiment.id, baselineId: null }, body: <>
        <p>{stateOf(experiment) === CUT_OFF ? "The server stopped during this experiment. Open it to continue." : `${experimentStatus(experiment)}. Open it to answer.`}</p>
        <dl className="grid grid-cols-[8rem_1fr] gap-y-2 border-t pt-4">
          {([["Agent", experiment.agentId], ["Model", experiment.model.modelId], ["Cases", experiment.summary.total], ["Passed", experiment.summary.passed], ["Failed", experiment.summary.failed], ["Need an answer", experiment.summary.waiting]] as const).map(([name, value]) => <div key={name} className="contents"><dt className="text-muted-foreground">{name}</dt><dd className="wrap-anywhere tabular-nums">{value}</dd></div>)}
        </dl>
      </>,
    })),
  ];
  const latest = news.map((item): Entry => ({
    key: item.key, status: item.bad ? "failed" : "completed", what: item.what, name: item.name, detail: item.detail, at: item.at, fresh: fresh.has(item), open: item.route.page === "experiments" ? "Open the experiment" : "Open the run", route: item.route,
    body: item.detail ? <p className="wrap-anywhere whitespace-pre-wrap">{item.detail}</p> : <p className="text-muted-foreground">No reason was given.</p>,
  }));
  return (
    <main className="flex min-h-0 flex-1 flex-col">
      <Bar title="Alerts" />
      <Inbox needed={entries} latest={latest} more={Boolean(value?.more)} loaded={value !== null && ended !== null && evals !== null} problem={problems} locked={locked} picked={picked} refused={refused} onPick={setPicked} show={show} />
    </main>
  );
}

interface Entry { key: string; status: string; what: string; name: string; detail: string; at: string; fresh?: boolean; open: string; route: Route; body: React.ReactNode }

/** The list, with the one somebody picked beside it. None opens by itself: its Approve could come up under the pointer. */
function Inbox({ needed, latest, more, loaded, problem, locked, picked, refused, onPick, show }: { needed: readonly Entry[]; latest: readonly Entry[]; more: boolean; loaded: boolean; problem: string; locked: boolean; picked: string | null; refused: Entry | null; onPick: (key: string | null) => void; show: (route: Route) => void }) {
  const entries = [...needed, ...latest], entry = entries.find(({ key }) => key === picked) ?? (refused?.key === picked ? refused : null);
  if (loaded && !problem && entries.length === 0 && !entry) return <Hero title="Nothing waits for you.">Approvals, runs that failed or were cut off, experiments and users' feedback show up here.</Hero>;
  return (
    <Split title={entry ? `${entry.what}: ${entry.name}` : "Alert"} width="w-[44%]" locked={locked} onClose={() => onPick(null)} details={entry ? (
      <div key={entry.key} className="flex h-full flex-col gap-4 overflow-y-auto p-4 text-sm">
        <div className="flex items-center justify-between gap-2">
          <p className="text-muted-foreground">{time(entry.at)}</p>
          <Button variant="outline" size="sm" onClick={() => show(entry.route)}>{entry.open}</Button>
        </div>
        {entry.body}
      </div>
    ) : null}>
      {problem && <p role="alert" className="text-destructive">{problem}</p>}
      {entries.length > 0 && (
        <div className="@container min-w-0 shrink-0 rounded-lg border">
          <Table className="@[40rem]:table-fixed">
            <TableHeader className="bg-muted/50"><TableRow><TableHead className="w-44">What</TableHead><TableHead className="@[40rem]:w-1/4">From</TableHead><TableHead className="@max-[40rem]:hidden">Details</TableHead><TableHead className="w-44 @max-md:hidden">Since</TableHead></TableRow></TableHeader>
            {(needed.length > 0 || loaded && !problem) && <Rows title="Needs you" empty="Nothing waits for you." entries={needed} picked={entry?.key} onPick={onPick} />}
            {latest.length > 0 && <Rows title="Last 24 hours" entries={latest} picked={entry?.key} onPick={onPick} />}
          </Table>
        </div>
      )}
      {more && <p className="text-muted-foreground">More runs wait. They show when you answer these.</p>}
    </Split>
  );
}

function Rows({ title, empty, entries, picked, onPick }: { title: string; empty?: string; entries: readonly Entry[]; picked: string | undefined; onPick: (key: string | null) => void }) {
  return (
    <TableBody aria-label={title} className="not-first-of-type:border-t">
      <TableRow className="bg-muted/30 hover:bg-muted/30"><TableHead scope="rowgroup" colSpan={4} className="h-8 text-xs text-muted-foreground">{title}{entries.length > 0 && <span className="ml-1.5 tabular-nums">{entries.length}</span>}</TableHead></TableRow>
      {entries.length === 0 && <TableRow className="hover:bg-transparent"><TableCell colSpan={4} className="text-muted-foreground">{empty}</TableCell></TableRow>}
      {entries.map(({ key, status, what, name, detail, at, fresh }) => (
        <TableRow key={key} data-state={key === picked ? "selected" : undefined} className="cursor-pointer" onClick={() => onPick(key === picked ? null : key)}>
          <TableCell><button type="button" aria-expanded={key === picked} aria-describedby={`alert ${key}`.replace(/\s/g, "-")} className={"flex max-w-full items-center gap-1.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50 " + (fresh === false ? "" : "font-medium")}><StatusIcon status={status} /><span className="truncate">{what}</span>{fresh && <span className="sr-only">, new</span>}</button></TableCell>
          <TableCell id={`alert ${key}`.replace(/\s/g, "-")} className="truncate @max-[40rem]:max-w-36">{name}</TableCell>
          <TableCell className="truncate text-muted-foreground @max-[40rem]:hidden">{detail}</TableCell>
          <TableCell className="truncate text-muted-foreground @max-md:hidden">{time(at)}</TableCell>
        </TableRow>
      ))}
    </TableBody>
  );
}

const toolOf = ({ actionRef }: Pick<InterruptData, "actionRef">) => actionRef?.toolExecutionId;
