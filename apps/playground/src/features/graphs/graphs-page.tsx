import { useCallback, useEffect, useRef, useState } from "react";
import type { BeavoryClient, GraphInfo, GraphRunData, JsonObject, JsonValue } from "@beavory/client";
import { ArrowLeftIcon, PlayIcon, SquareIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Approval, problemOf } from "@/features/chat/approval";
import { Json } from "@/features/chat/code";
import { JsonFormFields, SELECT_CLASS } from "@/features/chat/json-form-fields";
import { GraphCanvas } from "@/features/graphs/graph-canvas";
import { usePolled } from "@/hooks/use-polled";
import { errorOf } from "@/lib/chat-store";
import { time } from "@/lib/format";
import { canContinue, failedNodeOf, followed, NO_RUN, storedProgress, type GraphProgress } from "@/lib/graph-progress";
import { answerGraph, keyOf } from "@/lib/graph-run";
import { describeForm, readForm, type FormValues } from "@/lib/json-form";
import { readAll } from "@/lib/read-all";
import type { Route } from "@/lib/route";
import { WAITING } from "@/lib/run-list";
import { graphStatusOf, RUNS_PER_PAGE } from "@/lib/runs";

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
  const leaving = useRef(new AbortController()), given = useRef(new Map<string, JsonValue>()), failedNodes = useRef(new Map<string, string>());
  useEffect(() => { leaving.current = new AbortController(); return () => leaving.current.abort(); }, []);
  const { value: runs, refresh: refreshRuns } = usePolled(useCallback(() => client.getGraph(graphId).runs.list({ limit: RUNS_PER_PAGE }), [client, graphId]));
  const { value: stored, problem, refresh } = usePolled(useCallback(async () => {
    if (runId === null) return null;
    const read = client.getGraph(graphId).runs.get(runId), [run, steps] = await Promise.all([read.info(), readAll(options => read.steps(options))]);
    return { run, progress: storedProgress(run, steps, failedNodes.current.get(runId)) };
  }, [client, graphId, runId]));
  const following = live?.runId === runId ? live.progress : null, progress = following ?? stored?.progress ?? NO_RUN;
  useEffect(() => { setPicked(null); setFailure(""); }, [runId]);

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
  const run = stored?.run, node = picked === null ? undefined : progress.nodes.get(picked), asked = progress.status === "suspended" ? progress.run.interrupts.find(interrupt => interrupt.node === picked) : undefined;
  const running = progress.status === "running";
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2 text-sm">
        <select aria-label="Graph" className={SELECT_CLASS + " w-auto max-w-60"} value={graphId} onChange={event => show({ page: "graphs", graphId: event.target.value, runId: null })}>{graphs.map(({ id }) => <option key={id} value={id}>{id}</option>)}</select>
        <select aria-label="Run" className={SELECT_CLASS + " w-auto max-w-72"} value={runId ?? ""} onChange={event => show({ page: "graphs", graphId, runId: event.target.value || null })}>
          <option value="">New run</option>
          {runId !== null && !runs?.items.some(item => item.runId === runId) && <option value={runId}>{runId}</option>}
          {runs?.items.map(item => <option key={item.runId} value={item.runId}>{time(item.createdAt)}, {graphStatusOf(item) === WAITING ? "waiting" : graphStatusOf(item)}</option>)}
        </select>
        <span role="status" className={progress.status === "failed" ? "text-destructive" : "text-muted-foreground"}>{statusText(progress.status)}</span>
        {runId !== null && (running || progress.status === "suspended") && <Button variant="outline" size="sm" className="ml-auto" disabled={busy} onClick={() => void act(async () => { await client.getGraph(graphId).runs.get(runId).abort({ reason: STOP_REASON }); await refresh(); })}><SquareIcon />Stop</Button>}
        {runId !== null && run && !following && canContinue(progress) && <Button variant="outline" size="sm" className="ml-auto" disabled={busy} onClick={() => void act(() => go({ recover: { runId } }, { scope: run.scope }, progress))}>Continue</Button>}
      </div>
      <div className="flex min-h-0 flex-1 max-lg:flex-col max-lg:overflow-y-auto">
        <section aria-label="Drawing" className="min-h-72 min-w-0 flex-1 max-lg:flex-none max-lg:h-1/2"><GraphCanvas graph={graph} nodes={progress.nodes} picked={picked} onPick={setPicked} /></section>
        <aside aria-label={picked === null ? "Run" : "Node"} className="flex min-w-0 flex-col gap-4 overflow-y-auto p-4 text-sm max-lg:border-t max-lg:overflow-visible lg:w-96 lg:shrink-0 lg:border-l xl:w-md">
          {(failure || problem) && <p role="alert" className="wrap-anywhere text-destructive">{failure || problem}</p>}
          {picked !== null ? <>
            <div className="flex items-center gap-2"><Button variant="ghost" size="icon-sm" aria-label="Back to the run" onClick={() => setPicked(null)}><ArrowLeftIcon /></Button><h3 className="min-w-0 truncate font-medium">{picked}</h3><span className="ml-auto text-muted-foreground">{node?.status === "waiting" ? "waiting for a person" : node?.status ?? "has not run"}</span></div>
            {node?.status === "failed" && progress.run.error && <Problem {...progress.run.error} />}
            {asked && run && !following && (given.current.has(keyOf(run, asked.id))
              ? <p className="text-muted-foreground">Answered. The graph goes on when its other questions are answered too.</p>
              : <Approval key={keyOf(run, asked.id)} asker="graph" tools={[]} interrupt={{ kind: "decision", payload: asked.payload, responseJsonSchema: asked.responseJsonSchema, actionRef: null }}
                onAnswer={async value => {
                  await answerGraph(client, given.current, run, asked.id, value, async input => { await go(input, { scope: run.scope }, progress); });
                  await refresh();
                }} />)}
            {node?.updates.map(({ step, update }) => <Json key={step} title={`Update in step ${step + 1}`} value={update} />)}
          </> : runId !== null ? <>
            {progress.run.reason && <p className="wrap-anywhere text-muted-foreground">{progress.run.reason}</p>}
            {progress.run.error && <Problem {...progress.run.error} />}
            {progress.status === "failed" && failedNodeOf(progress) === undefined && <p className="text-muted-foreground">The server does not say which node failed. Its own log does.</p>}
            {progress.status === "suspended" && <p className="text-muted-foreground">Click a node with a clock to answer it.</p>}
            {run && <Json title="Input" value={run.input} />}
            {run?.context && <Json title="Context" value={run.context} />}
            {progress.run.state && <Json title="State" value={progress.run.state} />}
          </> : (
            <form className="flex flex-col gap-4" onSubmit={event => { event.preventDefault(); void start(); }}>
              <JsonFormFields form={form} values={values} onChange={setValues} jsonLabel="Input as JSON" />
              {contextForm && <><h3 className="font-medium">Context</h3><JsonFormFields form={contextForm} values={context} onChange={setContext} jsonLabel="Context as JSON" /></>}
              <p className="text-muted-foreground">The nodes run for real.</p>
              <Button type="submit" size="sm" className="self-start" disabled={busy}><PlayIcon />Run</Button>
            </form>
          )}
        </aside>
      </div>
    </div>
  );
}

function Problem({ code, message }: { code: string; message: string }) { return <p className="wrap-anywhere text-destructive"><code>{code}</code> {message}</p>; }
