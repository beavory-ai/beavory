import { useCallback, useState } from "react";
import type { AgentInfo, BeavoryClient } from "@beavory/client";
import { DatabaseIcon, PlusIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Choice } from "@/components/choice";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DatasetView } from "@/features/evals/dataset-view";
import { Field, Note, PanelForm, Problem, type Scorers, WithEvals, useAction } from "@/features/evals/parts";
import { Split } from "@/features/system/split";
import { usePolled } from "@/hooks/use-polled";
import { time } from "@/lib/format";
import { readAll } from "@/lib/read-all";
import type { Route } from "@/lib/route";

interface Props { client: BeavoryClient; agents: readonly AgentInfo[]; datasetId: string | null; locked: boolean; show: (route: Route) => void }

const PANEL_SIZE = 416;

/** Questions with what a good answer has. */
export function DatasetsPage(props: Props) {
  const { datasetId } = props;
  return <WithEvals client={props.client}>{scorers => datasetId === null ? <DatasetList {...props} scorers={scorers} /> : <DatasetView key={datasetId} {...props} datasetId={datasetId} scorers={scorers} />}</WithEvals>;
}

function DatasetList({ client, agents, scorers, locked, show }: Props & { scorers: Scorers }) {
  const [adding, setAdding] = useState(false);
  const { value: datasets, problem } = usePolled(useCallback(() => readAll(options => client.evals.datasets.list(options)), [client]));
  return (
    <Split title="New dataset" id="datasets" size={PANEL_SIZE} locked={locked} onClose={() => setAdding(false)}
      details={adding ? <NewDataset agents={agents} scorers={scorers} onCreate={async values => { const { id } = await client.evals.datasets.create(values); show({ page: "datasets", datasetId: id }); }} /> : null}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-muted-foreground">A dataset is a list of questions for one agent, each with what a good answer has.</p>
        <Button size="sm" aria-pressed={adding} onClick={() => setAdding(!adding)}><PlusIcon />New dataset</Button>
      </div>
      <Problem>{problem}</Problem>
      {datasets?.length === 0 && <EmptyState icon={DatabaseIcon} title="No datasets yet">Create one here, or add a run to one from Traces.</EmptyState>}
      {datasets && datasets.length > 0 && (
        <div className="bleed">
          <Table>
            <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Agent</TableHead><TableHead>Scorers</TableHead><TableHead>Description</TableHead><TableHead>Changed</TableHead></TableRow></TableHeader>
            <TableBody>
              {datasets.map(({ id, agentId, scorers, description, updatedAt }) => (
                <TableRow key={id} className="cursor-pointer" onClick={() => show({ page: "datasets", datasetId: id })}>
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
      {!scorers.length && !gone.length && <Note>The server's code defines none. The checks of each case still count.</Note>}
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

