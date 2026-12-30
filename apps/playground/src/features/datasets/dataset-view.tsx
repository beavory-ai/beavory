import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentInfo, BeavoryClient, EvalDatasetData } from "@beavory/client";
import { ChevronLeftIcon, PlayIcon, PlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CaseForm, CasesTable } from "@/features/datasets/cases-tab";
import { CompareView } from "@/features/datasets/compare-view";
import { datasetRoute, ScorerList, type DatasetsRoute, type Scorers } from "@/features/datasets/datasets-page";
import { ExperimentView } from "@/features/datasets/experiment-view";
import { ExperimentsTable } from "@/features/datasets/experiments-tab";
import { Confirm, Empty, Field, PanelForm, Problem, Remove, Unsaved, useAction, useUnsaved } from "@/features/datasets/parts";
import { RunForm } from "@/features/datasets/run-form";
import { Split } from "@/features/system/split";
import { usePolled } from "@/hooks/use-polled";
import type { ChatStore } from "@/lib/chat-store";
import { readAll } from "@/lib/read-all";
import type { Route } from "@/lib/route";

const PANEL_WIDTH = "w-[28rem] xl:w-[34rem]";
/** People change cases, not the page: they are read again after a change, and now and then for the changes of others. */
const CASES_EVERY_MS = 60_000;
const NEW_CASE = "new case", RUN = "run", SETTINGS = "settings";
const TITLES: Readonly<Record<string, string>> = { [NEW_CASE]: "New case", [RUN]: "Run experiment", [SETTINGS]: "Dataset" };

interface Props { client: BeavoryClient; store: ChatStore; agents: readonly AgentInfo[]; route: DatasetsRoute; datasetId: string; scorers: Scorers; locked: boolean; show: (route: Route) => void }

export function DatasetView({ client, store, agents, route, datasetId, scorers, locked, show }: Props) {
  const { view, experimentId, baselineId } = route;
  /** Asks first when the open form has changes. */
  const unsaved = useRef(false), [leaving, setLeaving] = useState<{ go: () => void } | null>(null), leave = (go: () => void) => { if (unsaved.current) setLeaving({ go }); else go(); };
  /** One of the panels above, or the case with this id. */
  const [panel, setPanel] = useState<{ kind: typeof NEW_CASE | typeof RUN | typeof SETTINGS } | { kind: "case"; id: string } | null>(null);
  const { value: dataset, problem, refresh } = usePolled(useCallback(() => client.evals.datasets.get(datasetId), [client, datasetId]), CASES_EVERY_MS);
  const { value: cases, problem: casesProblem, refresh: refreshCases } = usePolled(useCallback(() => readAll(options => client.evals.cases.list({ datasetId, ...options })), [client, datasetId]), CASES_EVERY_MS);
  // A panel lies beside the lists, so it would hide the experiment that was opened.
  useEffect(() => setPanel(null), [experimentId, baselineId]);
  const agent = agents.find(({ id }) => id === dataset?.agentId), back = () => show(datasetRoute(datasetId, view));
  const toggle = (kind: typeof NEW_CASE | typeof RUN | typeof SETTINGS) => leave(() => setPanel(panel?.kind === kind ? null : { kind }));
  const picked = panel?.kind === "case" ? cases?.find(({ id }) => id === panel.id) : undefined;
  if (!dataset) return problem ? <div className="flex flex-col items-start gap-3 p-4"><Problem>{problem}</Problem><Button size="sm" variant="outline" onClick={() => show(datasetRoute(null))}>All datasets</Button></div> : null;
  const details = !panel ? null
    : panel.kind === RUN ? <RunForm client={client} store={store} agent={agent} datasetId={datasetId} cases={cases?.length ?? null} onStart={id => { setPanel(null); show(datasetRoute(datasetId, "experiments", id)); }} />
      : panel.kind === SETTINGS ? <DatasetForm client={client} dataset={dataset} scorers={scorers} onSaved={refresh} onDeleted={() => show(datasetRoute(null))} />
        : panel.kind === NEW_CASE ? <CaseForm key={NEW_CASE} client={client} datasetId={datasetId} onSaved={refreshCases} onDone={() => setPanel(null)} />
          : picked ? <CaseForm key={picked.id} client={client} datasetId={datasetId} evalCase={picked} onSaved={refreshCases} onDone={() => setPanel(null)} />
            : <div className="p-4"><Empty>This case was deleted.</Empty></div>;
  return (
    <Unsaved value={unsaved}><div className="flex min-h-0 flex-1 flex-col">
      {leaving && <Confirm title="Leave without saving?" text="Your changes in this form are lost." action="Leave" onConfirm={async () => leaving.go()} onClose={() => setLeaving(null)} />}
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-sm">
        {experimentId === null
          ? <Button variant="ghost" size="sm" onClick={() => leave(() => show(datasetRoute(null)))}><ChevronLeftIcon />Datasets</Button>
          : <Button variant="ghost" size="sm" onClick={() => leave(back)}><ChevronLeftIcon />Experiments</Button>}
        <span className="min-w-0 truncate font-medium">{datasetId}</span><span className="truncate text-muted-foreground">{dataset.agentId}</span>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="ghost" size="sm" aria-pressed={panel?.kind === SETTINGS} onClick={() => toggle(SETTINGS)}>Settings</Button>
          {view === "cases" && <Button variant="outline" size="sm" aria-pressed={panel?.kind === NEW_CASE} onClick={() => toggle(NEW_CASE)}><PlusIcon />New case</Button>}
          <Button size="sm" aria-pressed={panel?.kind === RUN} onClick={() => toggle(RUN)}><PlayIcon />Run experiment</Button>
        </div>
      </div>
      {(problem || casesProblem) && <div className="border-b px-4 py-2"><Problem>{problem || casesProblem}</Problem></div>}
      {experimentId !== null && !panel ? (baselineId !== null
        ? <CompareView key={baselineId + "\n" + experimentId} client={client} baselineId={baselineId} experimentId={experimentId} />
        : <ExperimentView key={experimentId} client={client} agent={agent} experimentId={experimentId} locked={locked} onAnswered={refreshCases} onDeleted={back} />
      ) : (
        <Split title={panel ? TITLES[panel.kind] ?? "Case" : ""} width={PANEL_WIDTH} locked={locked} onClose={() => leave(() => setPanel(null))} details={details}>
          <Tabs value={view} onValueChange={next => leave(() => { setPanel(null); show(datasetRoute(datasetId, next as DatasetsRoute["view"])); })}>
            <TabsList><TabsTrigger value="cases" className="px-3">Cases{cases && ` ${cases.length}`}</TabsTrigger><TabsTrigger value="experiments" className="px-3">Experiments</TabsTrigger></TabsList>
          </Tabs>
          {view === "cases" ? cases && <CasesTable cases={cases} picked={panel?.kind === "case" ? panel.id : null} onPick={id => leave(() => setPanel(id === picked?.id ? null : { kind: "case", id }))} />
            : <ExperimentsTable client={client} agent={agent} datasetId={datasetId} show={route => leave(() => show(route))} />}
        </Split>
      )}
    </div></Unsaved>
  );
}

function DatasetForm({ client, dataset, scorers, onSaved, onDeleted }: { client: BeavoryClient; dataset: EvalDatasetData; scorers: Scorers; onSaved: () => Promise<void>; onDeleted: () => void }) {
  const [description, setDescription] = useState(dataset.description ?? ""), [chosen, setChosen] = useState<readonly string[]>(dataset.scorers), { busy, problem, act } = useAction();
  useUnsaved(description !== (dataset.description ?? "") || JSON.stringify([...chosen].sort()) !== JSON.stringify([...dataset.scorers].sort()));
  return (
    <PanelForm label="Dataset" footer={<><Remove what="dataset" warning="Its cases go with it. One with experiments stays until those are deleted." onRemove={async () => { await client.evals.datasets.delete(dataset.id); onDeleted(); }} /><Button type="submit" size="sm" disabled={busy}>Save</Button></>}
      onSubmit={() => void act(async () => { await client.evals.datasets.update(dataset.id, { description: description.trim() || null, scorers: [...chosen] }); await onSaved(); })}>
      <Field label="Description" value={description} onChange={setDescription} />
      <ScorerList scorers={scorers} chosen={chosen} onChange={setChosen} />
      <Problem>{problem}</Problem>
    </PanelForm>
  );
}
