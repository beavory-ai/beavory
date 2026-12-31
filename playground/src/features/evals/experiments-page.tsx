import { useCallback, useRef, useState } from "react";
import type { AgentInfo, BeavoryClient, EvalDatasetData } from "@beavory/client";
import { ChevronLeftIcon, FlaskConicalIcon, PlayIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Choice } from "@/components/choice";
import { Button } from "@/components/ui/button";
import { CompareView } from "@/features/evals/compare-view";
import { ExperimentView } from "@/features/evals/experiment-view";
import { ExperimentsTable } from "@/features/evals/experiments-table";
import { Note, Problem, WithEvals, useLeave } from "@/features/evals/parts";
import { RunForm } from "@/features/evals/run-form";
import { Split } from "@/features/system/split";
import { usePolled } from "@/hooks/use-polled";
import type { ChatStore } from "@/lib/chat-store";
import { listExperiments } from "@/lib/datasets";
import { readAll } from "@/lib/read-all";
import type { Route } from "@/lib/route";
import { ALL } from "@/lib/run-list";

const PER_PAGE = 20, PANEL_SIZE = 480;
/** One dataset costs one question, all of them many. */
const ONE_EVERY_MS = 5_000, ALL_EVERY_MS = 20_000, DATASETS_EVERY_MS = 60_000;
interface Props { client: BeavoryClient; store: ChatStore; agents: readonly AgentInfo[]; route: Extract<Route, { page: "experiments" }>; locked: boolean; show: (route: Route) => void }

/** How the agents did on their datasets each time. */
export function ExperimentsPage(props: Props) {
  const { client, agents, route, locked, show } = props, { datasetId, experimentId, baselineId } = route;
  const all = () => show({ ...route, experimentId: null, baselineId: null });
  return (
    <WithEvals client={client}>
      {() => experimentId === null ? <ExperimentList {...props} /> : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-11 shrink-0 items-center border-b px-3 py-1.5"><Button variant="ghost" size="sm" onClick={all}><ChevronLeftIcon />{datasetId === null ? "All experiments" : `Experiments of ${datasetId}`}</Button></div>
          {baselineId === null
            ? <ExperimentView key={experimentId} client={client} agents={agents} experimentId={experimentId} locked={locked} onDataset={id => show({ page: "datasets", datasetId: id })} onDeleted={all} />
            : <CompareView key={baselineId + "\n" + experimentId} client={client} baselineId={baselineId} experimentId={experimentId} />}
        </div>
      )}
    </WithEvals>
  );
}

function ExperimentList({ client, store, agents, route, locked, show }: Props) {
  const { datasetId, agentId } = route, [limit, setLimit] = useState(PER_PAGE), [running, setRunning] = useState(false), [chosen, setChosen] = useState<readonly string[]>([]), leave = useLeave();
  const { value: datasets, problem: datasetsProblem } = usePolled(useCallback(() => readAll(options => client.evals.datasets.list(options)), [client]), DATASETS_EVERY_MS);
  const shown = datasets?.filter(dataset => agentId === null || dataset.agentId === agentId), asked = datasetId !== null ? JSON.stringify([datasetId]) : shown && JSON.stringify(shown.map(({ id }) => id));
  const { value, problem } = usePolled(useCallback(async () => asked === undefined ? null : listExperiments(client, JSON.parse(asked) as string[], limit), [client, asked, limit]), datasetId === null ? ALL_EVERY_MS : ONE_EVERY_MS);
  // The list before stays while more of it is read, or a dataset is added; not when another one is asked for.
  const filter = JSON.stringify([datasetId, agentId]), last = useRef({ filter, page: value });
  if (value || last.current.filter !== filter) last.current = { filter, page: value };
  const { page } = last.current, gone = datasetId !== null && datasets?.every(({ id }) => id !== datasetId);
  const choose = (filter: { datasetId: string | null; agentId: string | null }) => leave(() => { setLimit(PER_PAGE); setChosen([]); show({ ...route, ...filter }); });
  /** The filters go on only if the new experiment is in their list. */
  const start = (dataset: EvalDatasetData, experimentId: string) => show({ ...route, datasetId: datasetId === null ? null : dataset.id, agentId: agentId === dataset.agentId ? agentId : null, experimentId });
  const agentIds = [...new Set(datasets?.map(({ agentId }) => agentId))].sort();
  return (
    <Split title="Run experiment" id="experiments" size={PANEL_SIZE} locked={locked} onClose={() => leave(() => setRunning(false))}
      details={running && datasets ? <RunPanel key={filter} client={client} store={store} agents={agents} datasets={datasets} first={gone ? undefined : datasetId ?? shown?.[0]?.id} onStart={start} /> : null}>
      <div className="flex flex-wrap items-center gap-2">
        <Choice label="Dataset" value={datasetId ?? ALL} onChange={id => choose({ datasetId: id === ALL ? null : id, agentId })} options={[[ALL, "All datasets"], ...(shown ?? []).map(({ id }) => [id, id] as const), ...(gone ? [[datasetId, datasetId] as const] : [])]} />
        <Choice label="Agent" value={agentId ?? ALL} onChange={id => choose({ agentId: id === ALL ? null : id, datasetId: id === ALL || datasets?.find(dataset => dataset.id === datasetId)?.agentId === id ? datasetId : null })} options={[[ALL, "All agents"], ...agentIds.map(id => [id, id] as const)]} />
        <Button size="sm" className="ml-auto" aria-pressed={running} disabled={!datasets?.length} onClick={() => leave(() => setRunning(!running))}><PlayIcon />Run experiment</Button>
      </div>
      <Problem>{problem || datasetsProblem}</Problem>
      {datasets?.length === 0 ? <EmptyState icon={FlaskConicalIcon} title="No datasets yet" action={<Button variant="outline" size="sm" onClick={() => show({ page: "datasets", datasetId: null })}>Create a dataset</Button>}>An experiment asks an agent every question of a dataset and scores the answers.</EmptyState>
        : page?.items.length === 0 && (gone ? <EmptyState icon={FlaskConicalIcon} title={`There is no dataset ${datasetId}`}>It may have been deleted.</EmptyState>
          : <EmptyState icon={FlaskConicalIcon} title="No experiments yet">Run experiment asks the agent every question of a dataset and scores the answers.</EmptyState>)}
      {page && page.items.length > 0 && <ExperimentsTable client={client} agents={agents} experiments={page.items} withDataset={datasetId === null} chosen={chosen} onChoose={setChosen} onOpen={({ id }, baseline) => leave(() => show({ ...route, experimentId: id, baselineId: baseline?.id ?? null }))} />}
      {page?.more && <Button variant="outline" size="sm" className="self-center" onClick={() => setLimit(limit + PER_PAGE)}>Show more</Button>}
    </Split>
  );
}

function RunPanel({ client, store, agents, datasets, first, onStart }: { client: BeavoryClient; store: ChatStore; agents: readonly AgentInfo[]; datasets: readonly EvalDatasetData[]; first: string | undefined; onStart: (dataset: EvalDatasetData, experimentId: string) => void }) {
  const [datasetId, setDataset] = useState(first ?? datasets[0]!.id), dataset = datasets.find(({ id }) => id === datasetId), leave = useLeave();
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-col gap-1.5 px-4 pt-4 text-sm"><label htmlFor="run-dataset" className="font-medium">Dataset</label><Choice id="run-dataset" className="w-full" value={datasetId} onChange={id => leave(() => setDataset(id))} options={datasets.map(({ id, agentId }) => [id, `${id} (${agentId})`] as const)} /></div>
      <div className="min-h-0 flex-1">{dataset ? <RunForm key={datasetId} client={client} store={store} agent={agents.find(({ id }) => id === dataset.agentId)} datasetId={datasetId} onStart={id => onStart(dataset, id)} /> : <div className="p-4"><Note>This dataset was deleted.</Note></div>}</div>
    </div>
  );
}
