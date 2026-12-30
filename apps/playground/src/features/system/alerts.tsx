import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentInfo, BeavoryClient, GraphRunData, InterruptData, JsonValue, ListedStreamData } from "@beavory/client";
import { StatusIcon } from "@/components/marks";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Approval, type AskingTool, type Question } from "@/features/chat/approval";
import { experimentStatus } from "@/features/evals/experiments-table";
import { useLeave } from "@/features/evals/parts";
import { Continue, continueRun } from "@/features/system/continue";
import { usePolled } from "@/hooks/use-polled";
import { useScorers } from "@/hooks/use-scorers";
import { errorOf, type ChatStore } from "@/lib/chat-store";
import { listExperiments, stateOf } from "@/lib/datasets";
import { time } from "@/lib/format";
import { answerGraph, GIVEN, keyOf } from "@/lib/graph-run";
import { newsOf, savedSeen, saveSeen, seenKey, unseen } from "@/lib/news";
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
interface Props { client: BeavoryClient; store: ChatStore; agents: readonly AgentInfo[]; locked: boolean; open: boolean; onOpen: (open: boolean) => void; onCount: (count: AlertCount) => void; show: (route: Route) => void }

/** All that waits for a person, to take care of in one place, and what happened lately, from every agent, graph and experiment. */
export function Alerts({ client, store, agents, locked, open, onOpen, onCount, show }: Props) {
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
  /** They count as seen once somebody closes the list. */
  const close = () => {
    if (fresh.size) { const all = [...seen, ...[...fresh].map(seenKey)].slice(-MAX_SEEN); saveSeen(all); setSeen(all); }
    onOpen(false);
  };
  const leave = useLeave(), go = (route: Route) => { close(); leave(() => show(route)); };
  return (
    <Sheet open={open && !locked} onOpenChange={next => { if (next) onOpen(true); else close(); }}>
      <SheetContent className="data-[side=right]:w-[92%] data-[side=right]:sm:max-w-xl">
        <SheetHeader className="border-b pr-12"><SheetTitle className="text-sm">Alerts</SheetTitle><SheetDescription>What waits for you and what happened, on the whole server.</SheetDescription></SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-4 pb-4 text-sm">
          {problems && <p role="alert" className="text-destructive">{problems}</p>}
          {value && ended && evals && !failed && toDo === 0 && <p className="text-muted-foreground">Nothing waits for you.</p>}
          {waiting.length > 0 && <Group title="Approvals and questions">
            {waiting.map(({ key, from, since, asker, question, tool, route, answer }) => (
              <Item key={key} name={from} since={since} open="Open the run" onOpen={() => go(route)}>
                <Approval interrupt={question} tools={tool ? [tool] : []} asker={asker} onAnswer={async value => { await answer(value); await refresh(); }} />
              </Item>
            ))}
            {value?.more && <p className="text-muted-foreground">More runs wait. They show when you answer these.</p>}
          </Group>}
          {cutOff.length > 0 && <Group title="Cut off">
            {cutOff.map(row => (
              <Item key={row.key} name={row.owner} since={row.startedAt} open="Open the run" onOpen={() => go(runRoute(row))}>
                <Continue onContinue={async () => { await continueRun(client, store, agents, row); await refreshEnded(); }} />
              </Item>
            ))}
          </Group>}
          {experiments.length > 0 && <Group title="Experiments that need you">
            {experiments.map(experiment => (
              <Item key={experiment.id} name={experiment.datasetId} since={experiment.createdAt} open="Open the experiment" onOpen={() => go({ page: "experiments", datasetId: null, agentId: null, experimentId: experiment.id, baselineId: null })}>
                <p className="flex items-center gap-1.5"><StatusIcon status={stateOf(experiment)} />{experimentStatus(experiment)}</p>
              </Item>
            ))}
          </Group>}
          {news.length > 0 && <Group title="Last 24 hours">
            <ul className="-mx-2 flex flex-col">
              {news.map(item => (
                <li key={item.key}>
                  <button type="button" className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50" onClick={() => go(item.route)}>
                    <StatusIcon status={item.bad ? "failed" : "completed"} />
                    <span className="min-w-0 flex-1"><span className={fresh.has(item) ? "font-medium" : ""}>{item.text}</span>{fresh.has(item) && <span className="sr-only">, new</span>}{item.detail && <span className="line-clamp-2 text-xs wrap-anywhere text-muted-foreground">{item.detail}</span>}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{time(item.at)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </Group>}
        </div>
      </SheetContent>
    </Sheet>
  );
}

const Group = ({ title, children }: { title: string; children: React.ReactNode }) => <section aria-label={title} className="flex min-w-0 flex-col gap-4"><h3 className="border-b pb-1 text-xs text-muted-foreground">{title}</h3>{children}</section>;
function Item({ name, since, open, onOpen, children }: { name: string; since: string; open: string; onOpen: () => void; children: React.ReactNode }) {
  return (
    <section aria-label={name} className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center gap-2">
        <h4 className="min-w-0 truncate font-medium">{name}</h4><span className="shrink-0 text-xs text-muted-foreground">{time(since)}</span>
        <Button variant="ghost" size="xs" className="ml-auto" onClick={onOpen}>{open}</Button>
      </div>
      {children}
    </section>
  );
}

const toolOf = ({ actionRef }: Pick<InterruptData, "actionRef">) => actionRef?.toolExecutionId;
