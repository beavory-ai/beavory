import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentInfo, BeavoryClient, GraphRunData, InterruptData, JsonValue, ListedStreamData } from "@beavory/client";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Approval, hasContent, problemOf, type AskingTool, type Question } from "@/features/chat/approval";
import { NotStored } from "@/features/system/not-stored";
import { Split } from "@/features/system/split";
import { usePolled } from "@/hooks/use-polled";
import type { ChatStore } from "@/lib/chat-store";
import { duration, json } from "@/lib/format";
import { answerGraph, keyOf } from "@/lib/graph-run";
import { describeForm } from "@/lib/json-form";
import { readAll } from "@/lib/read-all";
import { RUNS_PER_PAGE } from "@/lib/runs";

/** A longer question is only answered next to all of it. */
const MAX_INLINE_CHARS = 200;
const SUSPENDED = "suspended";

interface Waiting { key: string; title: string; owner: string; since: string; asker: "agent" | "graph"; question: Question; tool: AskingTool | null; answer: (value: JsonValue) => Promise<void> }

/** Everything on the server that waits for a person. */
export function ApprovalsPage({ client, store, agents, locked }: { client: BeavoryClient; store: ChatStore; agents: readonly AgentInfo[]; locked: boolean }) {
  // Kept over reads: the tool of a question never changes.
  const tools = useRef(new Map<string, AskingTool | null>());
  const given = useRef(new Map<string, JsonValue>());
  const stored = useMemo(() => agents.filter(agent => agent.links.sessions !== undefined), [agents]);
  const read = useCallback(async () => {
    const ofRun = (agent: AgentInfo, run: ListedStreamData) => store.read(agent, run.threadId, async thread => {
      const interrupts = (await readAll(options => thread.listInterrupts({ ...options, status: "pending" }))).filter(({ streamId }) => streamId === run.id);
      if (interrupts.some(({ id }) => !tools.current.has(id))) {
        const calls = await readAll(options => thread.listToolExecutions(options));
        for (const interrupt of interrupts) tools.current.set(interrupt.id, calls.find(({ id }) => id === toolOf(interrupt)) ?? null);
      }
      return interrupts.map((interrupt): Waiting => ({
        key: interrupt.id, title: (interrupt.actionRef as { toolName?: string } | null)?.toolName ?? "A question", owner: agent.id, since: interrupt.createdAt, asker: "agent", question: interrupt, tool: tools.current.get(interrupt.id) ?? null,
        answer: value => store.answer(agent, run.scope, interrupt, value),
      }));
    });
    const ofGraph = (run: GraphRunData) => run.interrupts.map((interrupt): Waiting => ({
      key: keyOf(run, interrupt.id), title: interrupt.node, owner: run.graphId, since: run.updatedAt, asker: "graph", tool: null,
      question: { kind: "decision", payload: interrupt.payload, responseJsonSchema: interrupt.responseJsonSchema, actionRef: null },
      answer: value => answerGraph(client, given.current, run, interrupt.id, value),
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
    // Who waits longest comes first.
    return { items: lists.flatMap(({ items }) => items).sort((a, b) => a.since.localeCompare(b.since)), more: lists.some(({ more }) => more) };
  }, [client, store, stored]);
  const { value: waiting, problem, refresh } = usePolled(read);
  const [picked, setPicked] = useState<Waiting | null>(null), [now, setNow] = useState(Date.now);
  useEffect(() => setNow(Date.now()), [waiting]);
  const answer = async (item: Waiting, value: JsonValue) => {
    await item.answer(value);
    // Another one may be open by now, with a half-written answer.
    setPicked(now => now?.key === item.key ? null : now);
    await refresh();
  };
  return (
    <Split title="Approval" locked={locked} onClose={() => setPicked(null)} details={picked && (
      <Approval key={picked.key} interrupt={picked.question} tools={picked.tool ? [picked.tool] : []} asker={picked.asker} onAnswer={value => answer(picked, value)} />
    )}>
      <p className="text-muted-foreground">Runs that wait for a person. Approving runs the tool for real.</p>
      <NotStored agents={agents} />
      {problem && <p role="alert" className="text-destructive">{problem}</p>}
      {waiting?.items.length === 0 && <p className="text-muted-foreground">Nothing waits for you.</p>}
      {waiting && waiting.items.length > 0 && (
        <div className="min-w-0 rounded-md border">
          <Table>
            <TableHeader><TableRow><TableHead className="min-w-52">Asks</TableHead><TableHead>From</TableHead><TableHead>Waiting</TableHead><TableHead className="w-px"><span className="sr-only">Answer</span></TableHead></TableRow></TableHeader>
            <TableBody>
              {waiting.items.map(item => (
                <TableRow key={item.key} data-state={item.key === picked?.key ? "selected" : undefined} className="cursor-pointer [&>td]:align-top" onClick={() => setPicked(item)}>
                  <TableCell className="whitespace-normal"><Asked item={item} /></TableCell>
                  <TableCell className="max-w-48 truncate">{item.owner}</TableCell>
                  <TableCell className="tabular-nums">{duration(Math.max(0, now - Date.parse(item.since)))}</TableCell>
                  <TableCell onClick={event => event.stopPropagation()}>{given.current.has(item.key) ? <span className="text-muted-foreground">Answered. The graph has more questions.</span> : <Answer item={item} onAnswer={value => answer(item, value)} onOpen={() => setPicked(item)} />}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {waiting?.more && <p className="text-muted-foreground">More runs wait. They show when you answer these.</p>}
    </Split>
  );
}

const toolOf = ({ actionRef }: Pick<InterruptData, "actionRef">) => actionRef?.toolExecutionId;
const isShort = (details: string): boolean => details.length <= MAX_INLINE_CHARS;
/** All that the person has to know to answer. */
const detailsOf = ({ question, tool }: Waiting): string => [question.payload, tool?.arguments ?? null].filter(hasContent).map(value => json(value, 0)).join("\n");

function Asked({ item }: { item: Waiting }) {
  const details = detailsOf(item);
  return (
    <>
      <p className="font-medium wrap-anywhere">{item.title}</p>
      {details && <pre className={"mt-1 font-mono text-xs" + (isShort(details) ? "" : " line-clamp-6") + " whitespace-pre-wrap text-muted-foreground wrap-anywhere"}>{details}</pre>}
    </>
  );
}

function Answer({ item, onAnswer, onOpen }: { item: Waiting; onAnswer: (value: JsonValue) => Promise<void>; onOpen: () => void }) {
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState("");
  if (!isShort(detailsOf(item)) || describeForm(item.question.responseJsonSchema).kind !== "confirm") return <Button variant="outline" size="xs" onClick={onOpen}>Review</Button>;
  const send = async (value: boolean) => {
    setBusy(true); setProblem("");
    try { await onAnswer(value); } catch (error) { setProblem(problemOf(error)); } finally { setBusy(false); }
  };
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex gap-2"><Button variant="outline" size="xs" disabled={busy} onClick={() => void send(false)}>Reject</Button><Button size="xs" disabled={busy} onClick={() => void send(true)}>Approve</Button></div>
      {problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}
    </div>
  );
}
