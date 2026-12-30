import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BeavoryClient, GraphInfo, GraphRunData, JsonObject } from "@beavory/client";
import { PlayIcon, SquareIcon } from "lucide-react";
import { Choice } from "@/components/choice";
import { Lane } from "@/components/lane";
import { StatusIcon } from "@/components/marks";
import { Side } from "@/components/side";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Approval } from "@/features/chat/approval";
import { JsonFormFields } from "@/features/chat/json-form-fields";
import { GraphCanvas, type DrawnNode } from "@/features/graphs/graph-canvas";
import { OwnRuns } from "@/features/graphs/own-runs";
import { RunSteps } from "@/features/graphs/run-steps";
import { TraceView } from "@/features/inspector/trace-view";
import { DETAILS_BESIDE, ROOMY } from "@/features/system/split";
import { useMedia } from "@/hooks/use-media";
import { usePolled } from "@/hooks/use-polled";
import { errorOf } from "@/lib/chat-store";
import { time } from "@/lib/format";
import { canContinue, failedNodeOf, followed, NO_RUN, storedProgress, type GraphProgress } from "@/lib/graph-progress";
import { answerGraph, GIVEN, keyOf } from "@/lib/graph-run";
import { describeForm, readForm, type FormValues } from "@/lib/json-form";
import { readAll } from "@/lib/read-all";
import type { Route } from "@/lib/route";
import { WAITING } from "@/lib/run-list";
import { graphStatusOf, RUNS_PER_PAGE } from "@/lib/runs";
import { graphTrace, type TraceItem } from "@/lib/trace-tree";

/** A run to read from top to bottom, or as the tree of its calls. */
const VIEWS = [["steps", "Steps"], ["trace", "Trace"]] as const;
const STOP_REASON = "Stopped in the playground";
const statusText = (status: string): string => status === WAITING ? "waiting for a person" : status;

interface Props { client: BeavoryClient; graphId: string | null; runId: string | null; locked: boolean; show: (route: Route) => void }

export function GraphsPage({ client, graphId, runId, locked, show }: Props) {
  const { value: graphs, problem } = usePolled(useCallback(() => client.listGraphs(), [client]));
  const graph = graphs?.find(({ id }) => id === graphId) ?? (graphId === null ? graphs?.[0] : undefined);
  if (problem && !graphs) return <p role="alert" className="p-4 text-sm text-destructive">{problem}</p>;
  if (!graphs) return null;
  if (!graph) return <p className="p-4 text-sm text-muted-foreground">{graphs.length ? `This server has no graph ${graphId}.` : "This server has no graphs. Register one with graphs, then restart the server."}</p>;
  return <GraphView key={graph.id} client={client} graphs={graphs} graph={graph} runId={runId} locked={locked} show={show} />;
}

function GraphView({ client, graphs, graph, runId, locked, show }: Omit<Props, "graphId"> & { graphs: readonly GraphInfo[]; graph: GraphInfo }) {
  const { id: graphId } = graph;
  /** With a count, so that a second click on a step goes to it again. */
  const [{ picked, turn }, setPick] = useState<{ picked: string | null; turn: number }>({ picked: null, turn: 0 }), setPicked = (picked: string | null) => setPick(({ turn }) => ({ picked, turn: turn + 1 }));
  const beside = useMedia(DETAILS_BESIDE), roomy = useMedia(ROOMY), [view, setView] = useState<string>("steps"), [values, setValues] = useState<FormValues>({}), [context, setContext] = useState<FormValues>({});
  const [inputOpen, setInputOpen] = useState(true), [runOpen, setRunOpen] = useState(runId !== null), [sheet, setSheet] = useState<"input" | "run" | null>(null), inputShown = inputOpen && (roomy || !runOpen);
  const openInput = (open: boolean) => { setInputOpen(open); if (open && !roomy) setRunOpen(false); };
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState("");
  /** The run this page started or continued, event by event, until storage has all of it. */
  const [live, setLive] = useState<{ runId: string; progress: GraphProgress } | null>(null);
  const leaving = useRef(new AbortController()), failedNodes = useRef(new Map<string, string>());
  useEffect(() => { leaving.current = new AbortController(); return () => leaving.current.abort(); }, []);
  const { value: runs, refresh: refreshRuns } = usePolled(useCallback(() => client.getGraph(graphId).runs.list({ limit: RUNS_PER_PAGE }), [client, graphId]));
  const { value: stored, problem, refresh } = usePolled(useCallback(async () => {
    if (runId === null) return null;
    const read = client.getGraph(graphId).runs.get(runId), [run, steps, agents] = await Promise.all([read.info(), readAll(options => read.steps(options)), readAll(options => read.agents(options))]);
    return { run, progress: storedProgress(run, steps, agents, failedNodes.current.get(runId)) };
  }, [client, graphId, runId]));
  const following = live?.runId === runId ? live.progress : null, progress = following ?? stored?.progress ?? NO_RUN;
  useEffect(() => { setPicked(null); setRunOpen(runId !== null); setSheet(null); setFailure(""); }, [runId]);
  // One that lost its place on a wider window does not come back by itself.
  useEffect(() => { if (beside) setSheet(null); }, [beside]);

  /** Resolves once the run goes on; its events arrive as state. */
  const go = async (input: JsonObject, options: { scope?: GraphRunData["scope"]; context?: JsonObject }, from: GraphProgress) => {
    const stream = await client.getGraph(graphId).stream(input as Parameters<ReturnType<BeavoryClient["getGraph"]>["stream"]>[0], options);
    let now = followed(from, { type: "graph.started", graphId, runId: stream.runId, startedAt: "" });
    const { signal } = leaving.current;
    setLive({ runId: stream.runId, progress: now });
    // Another run may have been started meanwhile; this one is then read from storage.
    const update = () => setLive(current => current?.runId === stream.runId ? { runId: stream.runId, progress: now } : current);
    void (async () => {
      // Leaving the loop closes the stream; the run goes on.
      try { for await (const event of stream) { if (signal.aborted) return; now = followed(now, event); update(); } }
      catch { /* The connection broke; storage tells the rest. */ }
      if (signal.aborted) return;
      const failed = failedNodeOf(now);
      if (failed === undefined) failedNodes.current.delete(stream.runId); else failedNodes.current.set(stream.runId, failed);
      await latest.current.refresh();
      setLive(current => current?.runId === stream.runId ? null : current);
      await latest.current.refreshRuns();
    })();
    return stream.runId;
  };
  const latest = useRef({ refresh, refreshRuns });
  latest.current = { refresh, refreshRuns };
  const act = async (action: () => Promise<unknown>, explain = (error: unknown) => errorOf(error).message) => {
    setBusy(true); setFailure("");
    try { await action(); } catch (error) { setFailure(explain(error)); } finally { setBusy(false); }
  };
  const form = describeForm(graph.inputJsonSchema), contextForm = graph.contextJsonSchema && describeForm(graph.contextJsonSchema);
  const start = () => act(async () => {
    const input = readForm(form, values) as JsonObject, options = contextForm ? { context: readForm(contextForm, context) as JsonObject } : {};
    show({ page: "graphs", graphId, runId: await go(input, options, NO_RUN) });
  });
  const run = stored?.run, running = progress.status === "running";
  const trace = useMemo(() => graphTrace(graphId, progress, run), [graphId, progress, run]);
  const question = ({ id, payload, responseJsonSchema }: GraphRunData["interrupts"][number]) => run && !following && (GIVEN.has(keyOf(run, id))
    ? <p className="p-3 text-muted-foreground">Answered. The graph goes on when its other questions are answered too.</p>
    : <Approval key={keyOf(run, id)} asker="graph" tools={[]} interrupt={{ kind: "decision", payload, responseJsonSchema, actionRef: null }}
      onAnswer={async value => {
        await answerGraph(client, GIVEN, run, id, value, async input => { await go(input, { scope: run.scope }, progress); });
        await refresh();
      }} />);
  const drawn = new Map([...new Set(trace.children.map(({ name }) => name))].map((name): [string, DrawnNode] => {
    const all = trace.children.filter(item => item.name === name), last = all.at(-1)!, asked = last.source.kind === "node" ? last.source.asked : null;
    return [name, { status: (last.status || null) as DrawnNode["status"], times: all.length, last, question: asked && <div className="*:rounded-none *:border-0">{question(asked)}</div> }];
  }));
  /** A node that ran again, to go from one time to another. */
  const times = ({ id, name, source }: TraceItem) => {
    const all = source.kind === "node" ? trace.children.filter(item => item.name === name) : [];
    return all.length > 1 && <Choice label="Time it ran" className="self-start" value={id} onChange={setPicked} options={all.map(({ id }, index) => [id, `Time ${index + 1} of ${all.length}`])} />;
  };
  const { error } = progress.run;
  /** `null`: the background, which is the whole run. */
  const pick = (id: string | null) => { setPicked(id); if (id !== null) { if (beside) setRunOpen(true); else setSheet("run"); } };
  const input = (
    <form aria-label="Input" className="flex min-h-0 flex-1 flex-col text-sm" onSubmit={event => { event.preventDefault(); void start(); }}>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        <JsonFormFields form={form} values={values} onChange={setValues} jsonLabel="Input as JSON" />
        {contextForm && <><h3 className="font-medium">Context</h3><JsonFormFields form={contextForm} values={context} onChange={setContext} jsonLabel="Context as JSON" /></>}
      </div>
      {/* On a narrow screen the page and its message are behind the sheet. */}
      <div className="flex shrink-0 flex-col gap-2 border-t p-3">{!beside && failure && <p role="alert" className="wrap-anywhere text-destructive">{failure}</p>}<Button type="submit" size="sm" className="w-full" disabled={busy}><PlayIcon />Run</Button></div>
    </form>
  );
  const views = runId !== null && <TabsList>{VIEWS.map(([value, name]) => <TabsTrigger key={value} value={value} className="px-3">{name}</TabsTrigger>)}</TabsList>;
  const details = (
    <>
      {runId === null ? <p className="p-4 text-sm text-muted-foreground">Run the graph, or choose an earlier run above.</p> : !progress.status ? null
        : <>
          {/* Both stay, with the place where the reader was. */}
          <TabsContent value="steps" keepMounted className="min-h-0"><RunSteps root={trace} picked={picked} turn={view === "steps" ? turn : null} show={show} /></TabsContent>
          <TabsContent value="trace" keepMounted className="min-h-0"><TraceView root={trace} picked={picked} turn={view === "trace" ? turn : null} onPick={setPicked} action={item => <>{times(item)}<OwnRuns item={item} show={show} /></>} /></TabsContent>
        </>}
    </>
  );
  return (
    <Tabs value={view} onValueChange={value => setView(value as string)} className="min-h-0 flex-1 gap-0">
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-sm">
        <Choice label="Graph" className="max-w-60" value={graphId} onChange={graphId => show({ page: "graphs", graphId, runId: null })} options={graphs.map(({ id }) => [id, id])} />
        {(runId !== null || !!runs?.items.length) && <Choice label="Run" className="max-w-72" value={runId ?? ""} onChange={id => show({ page: "graphs", graphId, runId: id || null })} options={[
          ...(runId === null ? [["", "Choose a run"] as const] : runs?.items.some(item => item.runId === runId) ? [] : [[runId, run ? time(run.createdAt) : "This run"] as const]),
          ...(runs?.items ?? []).map(item => [item.runId, `${time(item.createdAt)}, ${graphStatusOf(item) === WAITING ? "waiting" : graphStatusOf(item)}`] as const),
        ]} />}
        {/* Always there: a status that appears together with its text is not read out. */}
        <span role="status" className={"flex min-w-0 items-center gap-1.5 " + (progress.status === "failed" ? "text-destructive" : "text-muted-foreground")}>{progress.status && <StatusIcon status={progress.status} />}<span className="truncate">{statusText(progress.status)}</span></span>
        <div className="ml-auto flex items-center gap-2">
          {!beside && <Button variant="outline" size="sm" onClick={() => setSheet("input")}>Input</Button>}
          {runId !== null && !beside && <Button variant="ghost" size="sm" onClick={() => setSheet("run")}>Run details</Button>}
          {runId !== null && (running || progress.status === "suspended") && <Button variant="outline" size="sm" disabled={busy} onClick={() => void act(async () => { await client.getGraph(graphId).runs.get(runId).abort({ reason: STOP_REASON }); await refresh(); })}><SquareIcon />Stop</Button>}
          {runId !== null && run && !following && canContinue(progress) && <Button variant="outline" size="sm" disabled={busy} onClick={() => void act(() => go({ recover: { runId } }, { scope: run.scope }, progress))}>Continue</Button>}
        </div>
      </div>
      {(failure || problem || error) && <p role="alert" className="border-b px-4 py-2 text-sm wrap-anywhere text-destructive">{failure || problem || <><code>{error!.code}</code> {error!.message}</>}</p>}
      {progress.status === "failed" && failedNodeOf(progress) === undefined && <p className="border-b px-4 py-2 text-sm text-muted-foreground">The server does not say which node failed. Its own log does.</p>}
      <div className="flex min-h-0 flex-1 divide-x">
        {beside && <Lane title="Input" open={inputShown} onOpen={openInput} className="w-72 shrink-0">{input}</Lane>}
        <section aria-label="Drawing" className="min-h-0 min-w-0 flex-1"><GraphCanvas graph={graph} nodes={drawn} picked={picked} onPick={pick} /></section>
        {beside && <Lane title="Run details" side="right" open={runOpen} onOpen={setRunOpen} action={views} className={"shrink-0 " + (view === "trace" ? "w-[28rem] xl:w-[38rem]" : "w-[28rem]")}>{details}</Lane>}
      </div>
      {!beside && <>
        <Side side="left" title="Input" open={sheet === "input" && !locked} onOpen={open => setSheet(open ? "input" : null)}>{input}</Side>
        <Side side="right" title="Run details" open={sheet === "run" && !locked} onOpen={open => setSheet(open ? "run" : null)}><div className="flex h-full min-h-0 flex-col gap-2 pt-3"><div className="px-3">{views}</div>{details}</div></Side>
      </>}
    </Tabs>
  );
}
