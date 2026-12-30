import { useCallback, useState } from "react";
import type { AgentInfo, BeavoryClient, EvalExperimentData } from "@beavory/client";
import { PlusIcon } from "lucide-react";
import { Choice } from "@/components/choice";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DatasetView } from "@/features/datasets/dataset-view";
import { Empty, Field, PanelForm, Problem, useAction } from "@/features/datasets/parts";
import { Split } from "@/features/system/split";
import { usePolled } from "@/hooks/use-polled";
import { useScorers } from "@/hooks/use-scorers";
import type { ChatStore } from "@/lib/chat-store";
import { time } from "@/lib/format";
import { readAll } from "@/lib/read-all";
import type { Route } from "@/lib/route";

export type Scorers = readonly EvalExperimentData["scorers"][number][];
export type DatasetsRoute = Extract<Route, { page: "datasets" }>;
interface Props { client: BeavoryClient; store: ChatStore; agents: readonly AgentInfo[]; route: DatasetsRoute; locked: boolean; show: (route: Route) => void }

const PANEL_WIDTH = "w-[26rem]";
export const datasetRoute = (datasetId: string | null, view: DatasetsRoute["view"] = "cases", experimentId: string | null = null, baselineId: string | null = null): DatasetsRoute => ({ page: "datasets", datasetId, view, experimentId, baselineId });

/** Questions with what a good answer has, and how the agent did on them each time. */
export function DatasetsPage(props: Props) {
  const { value, problem } = useScorers(props.client);
  if (!value) return problem ? <div className="p-4"><Problem>{problem}</Problem></div> : null;
  if (!value.scorers) return <div className="p-4"><Empty>This server has no evals. Create them with <code>new Evals({"{ agents, scorers }"})</code> from <code>@beavory/evals</code>, give them to <code>new Beavory({"{ evals }"})</code>, then restart the server.</Empty></div>;
  return props.route.datasetId === null ? <DatasetList {...props} scorers={value.scorers} /> : <DatasetView key={props.route.datasetId} {...props} datasetId={props.route.datasetId} scorers={value.scorers} />;
}

function DatasetList({ client, agents, scorers, locked, show }: Props & { scorers: Scorers }) {
  const [adding, setAdding] = useState(false);
  const { value: datasets, problem } = usePolled(useCallback(() => readAll(options => client.evals.datasets.list(options)), [client]));
  return (
    <Split title="New dataset" width={PANEL_WIDTH} locked={locked} onClose={() => setAdding(false)}
      details={adding ? <NewDataset agents={agents} scorers={scorers} onCreate={async values => { const { id } = await client.evals.datasets.create(values); show(datasetRoute(id)); }} /> : null}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-muted-foreground">A dataset is a list of questions for one agent. An experiment asks all of them and scores the answers.</p>
        <Button size="sm" aria-pressed={adding} onClick={() => setAdding(!adding)}><PlusIcon />New dataset</Button>
      </div>
      <Problem>{problem}</Problem>
      {datasets?.length === 0 && <Empty>No datasets yet. Create one here, or add a run to one from Traces.</Empty>}
      {datasets && datasets.length > 0 && (
        <div className="min-w-0 rounded-lg border">
          <Table>
            <TableHeader className="bg-muted/50"><TableRow><TableHead>Name</TableHead><TableHead>Agent</TableHead><TableHead>Scorers</TableHead><TableHead>Description</TableHead><TableHead>Changed</TableHead></TableRow></TableHeader>
            <TableBody>
              {datasets.map(({ id, agentId, scorers, description, updatedAt }) => (
                <TableRow key={id} className="cursor-pointer" onClick={() => show(datasetRoute(id))}>
                  <TableCell><button type="button" className="max-w-64 truncate rounded-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{id}</button></TableCell>
                  <TableCell>{agentId}</TableCell>
                  <TableCell className="max-w-64 truncate text-muted-foreground">{scorers.join(", ") || "–"}</TableCell>
                  <TableCell className="max-w-80 truncate text-muted-foreground">{description}</TableCell>
                  <TableCell className="text-muted-foreground">{time(updatedAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </Split>
  );
}

function NewDataset({ agents, scorers, onCreate }: { agents: readonly AgentInfo[]; scorers: Scorers; onCreate: (values: Parameters<BeavoryClient["evals"]["datasets"]["create"]>[0]) => Promise<void> }) {
  const [id, setId] = useState(""), [agentId, setAgent] = useState(agents[0]?.id ?? ""), [description, setDescription] = useState(""), [chosen, setChosen] = useState<readonly string[]>([]);
  const { busy, problem, act } = useAction();
  return (
    <PanelForm label="New dataset" footer={<Button type="submit" size="sm" disabled={busy || !id.trim() || !agentId}>Create</Button>}
      onSubmit={() => void act(() => onCreate({ id: id.trim(), agentId, scorers: [...chosen], ...(description.trim() ? { description: description.trim() } : {}) }))}>
      <div className="flex flex-col gap-1.5"><Label htmlFor="dataset-name">Name</Label><Input id="dataset-name" aria-required value={id} onChange={event => setId(event.target.value)} /></div>
      <div className="flex flex-col gap-1.5"><Label htmlFor="dataset-agent">Agent</Label><Choice id="dataset-agent" className="w-full" value={agentId} onChange={setAgent} options={agents.map(({ id }) => [id, id])} /></div>
      <Field label="Description" value={description} onChange={setDescription} />
      <ScorerList scorers={scorers} chosen={chosen} onChange={setChosen} />
      <Problem>{problem}</Problem>
    </PanelForm>
  );
}

/** The scorers to use, each with what it takes to pass. */
export function ScorerList({ scorers, chosen, onChange }: { scorers: Scorers; chosen: readonly string[]; onChange: (chosen: string[]) => void }) {
  // One that the code no longer has must stay visible, so that it can be taken off.
  const gone = chosen.filter(id => !scorers.some(scorer => scorer.id === id));
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1.5 text-sm font-medium">Scorers</legend>
      {!scorers.length && !gone.length && <Empty>The server's code defines none. The checks of each case still count.</Empty>}
      {[...scorers, ...gone.map(id => ({ id, min: null, judge: null }))].map(({ id, min, judge }) => (
        <label key={id} className="flex items-start gap-2">
          <Checkbox className="mt-0.5" checked={chosen.includes(id)} onCheckedChange={on => onChange(on ? [...chosen, id] : chosen.filter(other => other !== id))} />
          <span className="flex min-w-0 flex-col">
            <span>{id}{min !== null && <span className="text-muted-foreground"> passes from {min}</span>}</span>
            {judge && <span className="line-clamp-3 text-xs text-muted-foreground">A model judges: {judge.criteria}</span>}
            {gone.includes(id) && <span className="text-xs text-destructive">No longer in the server's code</span>}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

