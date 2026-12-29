import { useCallback, useMemo, useRef, useState } from "react";
import type { AgentInfo, BeavoryClient, GraphRunData, InterruptData, JsonValue, ListedStreamData } from "@beavory/client";
import { CircleAlertIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Approval, type AskingTool, type Question } from "@/features/chat/approval";
import { usePolled } from "@/hooks/use-polled";
import type { ChatStore } from "@/lib/chat-store";
import { time } from "@/lib/format";
import { answerGraph, GIVEN, keyOf } from "@/lib/graph-run";
import { readAll } from "@/lib/read-all";
import { routePath, type Route } from "@/lib/route";
import { RUNS_PER_PAGE } from "@/lib/runs";

const SUSPENDED = "suspended";
/** It asks every agent and graph, on every page. */
const POLL_MS = 10_000;

interface Waiting { key: string; from: string; since: string; asker: "agent" | "graph"; question: Question; tool: AskingTool | null; route: Route; answer: (value: JsonValue) => Promise<void> }
interface Props { client: BeavoryClient; store: ChatStore; agents: readonly AgentInfo[]; route: Route; locked: boolean; show: (route: Route) => void }

/** Says on every page that runs wait for a person, and lets them be answered there. */
export function ApprovalAlert({ client, store, agents, route, locked, show }: Props) {
  // Kept over reads: the tool of a question never changes.
  const tools = useRef(new Map<string, AskingTool | null>());
  const stored = useMemo(() => agents.filter(agent => agent.links.sessions !== undefined), [agents]);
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
    const lists = await Promise.all([
      ...stored.map(async agent => {
        const runs = (await readAll(options => client.getAgent(agent.id).listStreams({ ...options, status: SUSPENDED }))).toReversed();
        return { more: runs.length > RUNS_PER_PAGE, items: (await Promise.all(runs.slice(0, RUNS_PER_PAGE).map(run => ofRun(agent, run)))).flat() };
      }),
      ...(await client.listGraphs()).map(async ({ id }) => {
        const runs = (await readAll(options => client.getGraph(id).runs.list({ ...options, status: SUSPENDED }))).toReversed();
        return { more: runs.length > RUNS_PER_PAGE, items: runs.slice(0, RUNS_PER_PAGE).flatMap(ofGraph) };
      }),
    ]);
    return { items: lists.flatMap(({ items }) => items).sort((a, b) => a.since.localeCompare(b.since)), more: lists.some(({ more }) => more) };
  }, [client, store, stored]);
  const { value, problem, refresh } = usePolled(read, POLL_MS), [open, setOpen] = useState(false);
  const waiting = value?.items.filter(({ key }) => !GIVEN.has(key)) ?? [];
  // The page of a run asks by itself.
  const elsewhere = waiting.filter(item => routePath(item.route) !== routePath(route)).length;
  return (
    <>
      {elsewhere > 0 && (
        <div role="status" className="flex items-center gap-2 border-b bg-muted px-4 py-1.5 text-sm">
          <CircleAlertIcon className="size-4 shrink-0" />
          <p className="min-w-0 flex-1">{elsewhere}{value?.more && "+"} {elsewhere === 1 ? "approval is" : "approvals are"} waiting for you</p>
          <Button size="xs" onClick={() => setOpen(true)}>Review</Button>
        </div>
      )}
      <Sheet open={open && !locked} onOpenChange={setOpen}>
        <SheetContent className="data-[side=right]:w-[92%] data-[side=right]:sm:max-w-xl">
          <SheetHeader className="border-b pr-12"><SheetTitle className="text-sm">Waiting for you</SheetTitle><SheetDescription>The longest waiting first.</SheetDescription></SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-4 pb-4 text-sm">
            {problem && <p role="alert" className="text-destructive">{problem}</p>}
            {value && waiting.length === 0 && <p className="text-muted-foreground">Nothing waits for you.</p>}
            {waiting.map(({ key, from, since, asker, question, tool, route, answer }) => (
              <section key={key} aria-label={from} className="flex min-w-0 flex-col gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="min-w-0 truncate font-medium">{from}</h3><span className="shrink-0 text-xs text-muted-foreground">{time(since)}</span>
                  <Button variant="ghost" size="xs" className="ml-auto" onClick={() => { setOpen(false); show(route); }}>Open the run</Button>
                </div>
                <Approval interrupt={question} tools={tool ? [tool] : []} asker={asker} onAnswer={async value => { await answer(value); await refresh(); }} />
              </section>
            ))}
            {value?.more && <p className="text-muted-foreground">More runs wait. They show when you answer these.</p>}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}

const toolOf = ({ actionRef }: Pick<InterruptData, "actionRef">) => actionRef?.toolExecutionId;
