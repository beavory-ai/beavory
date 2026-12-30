import { useCallback, useState } from "react";
import type { AgentInfo, BeavoryClient, EvalDatasetData } from "@beavory/client";
import { ChevronLeftIcon, PlayIcon } from "lucide-react";
import { Choice } from "@/components/choice";
import { Button } from "@/components/ui/button";
import { CompareView } from "@/features/evals/compare-view";
import { ExperimentView } from "@/features/evals/experiment-view";
import { ExperimentsTable } from "@/features/evals/experiments-table";
import { Empty, Problem, Unsaved, useLeave, WithEvals } from "@/features/evals/parts";
import { RunForm } from "@/features/evals/run-form";
import { Split } from "@/features/system/split";
import { usePolled } from "@/hooks/use-polled";
import type { ChatStore } from "@/lib/chat-store";
import { listExperiments } from "@/lib/datasets";
import { readAll } from "@/lib/read-all";
import type { Route } from "@/lib/route";
import { ALL } from "@/lib/run-list";

const PER_PAGE = 20, PANEL_WIDTH = "w-[28rem] xl:w-[34rem]";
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
  const { datasetId } = route, [agentId, setAgent] = useState(ALL), [limit, setLimit] = useState(PER_PAGE), [running, setRunning] = useState(false), { unsaved, leave, asking } = useLeave();
  const { value: datasets, problem: datasetsProblem } = usePolled(useCallback(() => readAll(options => client.evals.datasets.list(options)), [client]), DATASETS_EVERY_MS);
  const shown = datasets?.filter(dataset => agentId === ALL || dataset.agentId === agentId), asked = datasetId !== null ? JSON.stringify([datasetId]) : shown && JSON.stringify(shown.map(({ id }) => id));
  const { value: page, problem } = usePolled(useCallback(async () => asked === undefined ? null : listExperiments(client, JSON.parse(asked) as string[], limit), [client, asked, limit]), datasetId === null ? ALL_EVERY_MS : ONE_EVERY_MS);
  const choose = (datasetId: string | null) => { setLimit(PER_PAGE); show({ ...route, datasetId }); };
  const chooseAgent = (next: string) => { setAgent(next); if (next !== ALL && datasets?.find(({ id }) => id === datasetId)?.agentId !== next) choose(null); };
  const agentIds = [...new Set(datasets?.map(({ agentId }) => agentId))].sort();
  return (
    <Unsaved value={unsaved}>
      {asking}
      <Split title="Run experiment" width={PANEL_WIDTH} locked={locked} onClose={() => leave(() => setRunning(false))}
        details={running && datasets ? <RunPanel client={client} store={store} agents={agents} datasets={datasets} first={datasetId ?? shown?.[0]?.id} leave={leave} onStart={id => show({ ...route, experimentId: id })} /> : null}>
        <div className="flex flex-wrap items-center gap-2">
          <Choice label="Dataset" value={datasetId ?? ALL} onChange={id => leave(() => choose(id === ALL ? null : id))} options={[[ALL, "All datasets"], ...(shown ?? []).map(({ id }) => [id, id] as const)]} />
          <Choice label="Agent" value={agentId} onChange={id => leave(() => chooseAgent(id))} options={[[ALL, "All agents"], ...agentIds.map(id => [id, id] as const)]} />
          <Button size="sm" className="ml-auto" aria-pressed={running} disabled={!datasets?.length} onClick={() => leave(() => setRunning(!running))}><PlayIcon />Run experiment</Button>
        </div>
        <Problem>{problem || datasetsProblem}</Problem>
        {datasets?.length === 0 ? <Empty>An experiment asks an agent every question of a dataset and scores the answers. <Button variant="link" className="h-auto p-0" onClick={() => show({ page: "datasets", datasetId: null })}>Create a dataset</Button> first.</Empty>
          : page?.items.length === 0 && <Empty>No experiments yet. Run experiment asks the agent every question of a dataset and scores the answers.</Empty>}
        {page && page.items.length > 0 && <ExperimentsTable client={client} agents={agents} experiments={page.items} withDataset={datasetId === null} onOpen={({ id }, baseline) => leave(() => show({ ...route, experimentId: id, baselineId: baseline?.id ?? null }))} />}
        {page?.more && <Button variant="outline" size="sm" className="self-center" onClick={() => setLimit(limit + PER_PAGE)}>Show more</Button>}
      </Split>
    </Unsaved>
  );
}

function RunPanel({ client, store, agents, datasets, first, leave, onStart }: { client: BeavoryClient; store: ChatStore; agents: readonly AgentInfo[]; datasets: readonly EvalDatasetData[]; first: string | undefined; leave: (go: () => void) => void; onStart: (experimentId: string) => void }) {
  const [datasetId, setDataset] = useState(first ?? datasets[0]!.id), dataset = datasets.find(({ id }) => id === datasetId);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-col gap-1.5 px-4 pt-4 text-sm"><label htmlFor="run-dataset" className="font-medium">Dataset</label><Choice id="run-dataset" className="w-full" value={datasetId} onChange={id => leave(() => setDataset(id))} options={datasets.map(({ id, agentId }) => [id, `${id} (${agentId})`] as const)} /></div>
      <div className="min-h-0 flex-1">{dataset ? <RunForm key={datasetId} client={client} store={store} agent={agents.find(({ id }) => id === dataset.agentId)} datasetId={datasetId} onStart={onStart} /> : <div className="p-4"><Empty>This dataset was deleted.</Empty></div>}</div>
    </div>
  );
}
