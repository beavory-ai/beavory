import { useCallback, useEffect, useRef, useState } from "react";
import type { BeavoryClient, GraphInfo, GraphRunData, JsonObject } from "@beavory/client";
import { PlayIcon, SquareIcon, WorkflowIcon } from "lucide-react";
import { Choice } from "@/components/choice";
import { StatusIcon } from "@/components/marks";
import { Button } from "@/components/ui/button";
import { Approval, problemOf } from "@/features/chat/approval";
import { JsonFormFields } from "@/features/chat/json-form-fields";
import { GraphCanvas } from "@/features/graphs/graph-canvas";
import { TraceView } from "@/features/inspector/trace-view";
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
import { graphTrace } from "@/lib/trace-tree";

const STOP_REASON = "Stopped in the playground";
const statusText = (status: string): string => status === WAITING ? "waiting for a person" : status;

interface Props { client: BeavoryClient; graphId: string | null; runId: string | null; show: (route: Route) => void }

export function GraphsPage({ client, graphId, runId, show }: Props) {
  const { value: graphs, problem } = usePolled(useCallback(() => client.listGraphs(), [client]));
  const graph = graphs?.find(({ id }) => id === graphId) ?? (graphId === null ? graphs?.[0] : undefined);
  if (problem && !graphs) return <p role="alert" className="p-4 text-sm text-destructive">{problem}</p>;
  if (!graphs) return null;
  if (!graph) return <p className="p-4 text-sm text-muted-foreground">{graphs.length ? `This server has no graph ${graphId}.` : "This server has no graphs. Register one with graphs, then restart the server."}</p>;
  return <GraphView key={graph.id} client={client} graphs={graphs} graph={graph} runId={runId} show={show} />;
}

function GraphView({ client, graphs, graph, runId, show }: { client: BeavoryClient; graphs: readonly GraphInfo[]; graph: GraphInfo; runId: string | null; show: Props["show"] }) {
  const { id: graphId } = graph;
  const [picked, setPicked] = useState<string | null>(null), [values, setValues] = useState<FormValues>({}), [context, setContext] = useState<FormValues>({});
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState("");
  /** The run this page started or continued, event by event, until storage has all of it. */
  const [live, setLive] = useState<{ runId: string; progress: GraphProgress } | null>(null);
  const leaving = useRef(new AbortController()), failedNodes = useRef(new Map<string, string>());
  useEffect(() => { leaving.current = new AbortController(); return () => leaving.current.abort(); }, []);
  const { value: runs, refresh: refreshRuns } = usePolled(useCallback(() => client.getGraph(graphId).runs.list({ limit: RUNS_PER_PAGE }), [client, graphId]));
  const { value: stored, problem, refresh } = usePolled(useCallback(async () => {
    if (runId === null) return null;
    const read = client.getGraph(graphId).runs.get(runId), [run, steps] = await Promise.all([read.info(), readAll(options => read.steps(options))]);
    return { run, progress: storedProgress(run, steps, failedNodes.current.get(runId)) };
  }, [client, graphId, runId]));
  const following = live?.runId === runId ? live.progress : null, progress = following ?? stored?.progress ?? NO_RUN;
  useEffect(() => { setPicked(null); setFailure(""); }, [runId]);
  // Whatever was open, a question comes to the front.
  useEffect(() => { if (progress.status === WAITING) setPicked(null); }, [progress.status]);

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
  const run = stored?.run, running = progress.status === "running", trace = graphTrace(graphId, progress, run);
  // A node that asks comes first, until the user looks at another step.
  const asking = trace.children.find(({ source }) => source.kind === "node" && source.asked && run && !GIVEN.has(keyOf(run, source.asked.id))), shown = picked ?? asking?.id ?? trace.id;
  const pickNode = useCallback((name: string | null) => setPicked(name === null ? null : latestIds.current.get(name) ?? null), []), latestIds = useRef(new Map<string, string>());
  latestIds.current = new Map(trace.children.map(({ name, id }) => [name, id]));
  const question = ({ id, payload, responseJsonSchema }: GraphRunData["interrupts"][number]) => run && !following && (GIVEN.has(keyOf(run, id))
    ? <p className="text-muted-foreground">Answered. The graph goes on when its other questions are answered too.</p>
    : <Approval key={keyOf(run, id)} asker="graph" tools={[]} interrupt={{ kind: "decision", payload, responseJsonSchema, actionRef: null }}
      onAnswer={async value => {
        await answerGraph(client, GIVEN, run, id, value, async input => { await go(input, { scope: run.scope }, progress); });
        setPicked(null);
        await refresh();
      }} />);
  return (
    <div className="flex min-h-0 flex-1 max-lg:flex-col max-lg:overflow-y-auto">
      <div className="flex min-w-0 flex-col max-lg:shrink-0 max-lg:border-b lg:w-2/5 lg:border-r">
        <div className="flex h-11 shrink-0 items-center border-b px-3"><Choice label="Graph" className="max-w-full" value={graphId} onChange={graphId => show({ page: "graphs", graphId, runId: null })} options={graphs.map(({ id }) => [id, id])} /></div>
        <section aria-label="Drawing" className="min-h-0 flex-1 max-lg:h-96 max-lg:flex-none"><GraphCanvas graph={graph} nodes={progress.nodes} picked={trace.children.find(({ id }) => id === shown)?.name ?? null} onPick={pickNode} /></section>
        <form aria-label="Input" className="flex max-h-1/2 shrink-0 flex-col border-t text-sm max-lg:max-h-none" onSubmit={event => { event.preventDefault(); void start(); }}>
          <div className="flex min-h-0 flex-col gap-4 overflow-y-auto p-4">
            <h3 className="font-medium">Input</h3>
            <JsonFormFields form={form} values={values} onChange={setValues} jsonLabel="Input as JSON" />
            {contextForm && <><h3 className="font-medium">Context</h3><JsonFormFields form={contextForm} values={context} onChange={setContext} jsonLabel="Context as JSON" /></>}
          </div>
          <div className="flex shrink-0 items-center justify-between gap-2 border-t px-4 py-2"><p className="text-xs text-muted-foreground">The nodes run for real.</p><Button type="submit" size="sm" disabled={busy}><PlayIcon />Run</Button></div>
        </form>
      </div>
      <div className="flex min-w-0 flex-1 flex-col max-lg:min-h-svh">
        <div className="flex h-11 shrink-0 items-center gap-2 border-b px-3 text-sm">
          <Choice label="Run" className="min-w-0 max-w-80" value={runId ?? ""} onChange={id => show({ page: "graphs", graphId, runId: id || null })} options={[
            ["", "New run"],
            ...(runId !== null && !runs?.items.some(item => item.runId === runId) ? [[runId, runId] as const] : []),
            ...(runs?.items ?? []).map(item => [item.runId, `${time(item.createdAt)}, ${graphStatusOf(item) === WAITING ? "waiting" : graphStatusOf(item)}`] as const),
          ]} />
          <span role="status" className={"flex min-w-0 items-center gap-1.5 " + (progress.status === "failed" ? "text-destructive" : "text-muted-foreground")}>{progress.status && <StatusIcon status={progress.status} />}<span className="truncate">{statusText(progress.status)}</span></span>
          {runId !== null && (running || progress.status === "suspended") && <Button variant="outline" size="sm" className="ml-auto" disabled={busy} onClick={() => void act(async () => { await client.getGraph(graphId).runs.get(runId).abort({ reason: STOP_REASON }); await refresh(); })}><SquareIcon />Stop</Button>}
          {runId !== null && run && !following && canContinue(progress) && <Button variant="outline" size="sm" className="ml-auto" disabled={busy} onClick={() => void act(() => go({ recover: { runId } }, { scope: run.scope }, progress))}>Continue</Button>}
        </div>
        {(failure || problem) && <p role="alert" className="border-b px-4 py-2 text-sm wrap-anywhere text-destructive">{failure || problem}</p>}
        {progress.status === "failed" && failedNodeOf(progress) === undefined && <p className="border-b px-4 py-2 text-sm text-muted-foreground">The server does not say which node failed. Its own log does.</p>}
        {runId === null
          ? <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm"><span className="flex size-10 items-center justify-center rounded-lg border"><WorkflowIcon className="size-5 text-muted-foreground" /></span><p className="font-medium">No run yet</p><p className="text-muted-foreground">Fill in the input and click Run to see every step here.</p></div>
          : <div className="min-h-0 flex-1"><TraceView root={trace} picked={shown} onPick={setPicked} action={({ source }) => source.kind === "node" && source.asked ? question(source.asked) : null} /></div>}
      </div>
    </div>
  );
}
