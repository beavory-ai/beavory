import { useEffect, useRef, useState } from "react";
import type { AgentInfo, BeavoryClient, EvalExperimentData } from "@beavory/client";
import { StatusIcon, statusName } from "@/components/marks";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { averagesOf, samePrompt, stateOf } from "@/lib/datasets";
import { time } from "@/lib/format";

const score = (value: number | undefined): string => value === undefined ? "–" : value.toFixed(2);
export function experimentStatus(experiment: EvalExperimentData): string {
  const { summary: { waiting } } = experiment, state = stateOf(experiment);
  return state === "waiting" ? `${waiting} ${waiting === 1 ? "result needs" : "results need"} an answer` : statusName(state);
}
export const promptName = (experiment: EvalExperimentData, agent: AgentInfo | undefined): string => agent && samePrompt(experiment.instructions, agent.instructions) ? "the agent's" : "another";

/** Two of them can be compared when they asked the same questions, so when they have the same dataset. */
export function ExperimentsTable({ client, agents, experiments, withDataset, chosen, onChoose, onOpen }: { client: BeavoryClient; agents: readonly AgentInfo[]; experiments: readonly EvalExperimentData[]; withDataset: boolean; chosen: readonly string[]; onChoose: (ids: string[]) => void; onOpen: (experiment: EvalExperimentData, baseline?: EvalExperimentData) => void }) {
  const averages = useAverages(client, experiments), scorers = [...new Set(experiments.flatMap(({ scorers }) => scorers.map(({ id }) => id)))].sort();
  // One that is no longer in the list cannot be compared.
  const picked = experiments.filter(({ id }) => chosen.includes(id)), [first] = picked;
  const compare = () => {
    const [baseline, experiment] = [...picked].sort((a, b) => a.createdAt < b.createdAt ? -1 : 1);
    onOpen(experiment!, baseline);
  };
  return (
    <>
      <div className="flex items-center gap-2"><Button variant="outline" size="sm" disabled={picked.length !== 2} onClick={compare}>Compare</Button><p className="text-xs text-muted-foreground">{picked.length === 2 ? "The older one is the baseline." : first ? `Tick another one of ${first.datasetId}.` : "Tick two of the same dataset to compare them."}</p></div>
      <div className="min-w-0 rounded-lg border">
        <Table>
          <TableHeader className="bg-muted/50"><TableRow>
            <TableHead className="w-8"><span className="sr-only">Compare</span></TableHead><TableHead>Started</TableHead>{withDataset && <TableHead>Dataset</TableHead>}<TableHead>Agent</TableHead><TableHead>Prompt</TableHead><TableHead>Model</TableHead><TableHead className="text-right">Passed</TableHead>
            {scorers.map(id => <TableHead key={id} className="text-right">{id}</TableHead>)}<TableHead>Status</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {experiments.map(experiment => {
              const { id, datasetId, agentId, createdAt, model, summary } = experiment, on = picked.includes(experiment), other = first !== undefined && (picked.length === 2 || first.datasetId !== datasetId);
              return (
                <TableRow key={id} className="cursor-pointer" onClick={() => onOpen(experiment)}>
                  <TableCell onClick={event => event.stopPropagation()}><Checkbox aria-label={`Compare the experiment of ${datasetId}, ${time(createdAt)}`} checked={on} disabled={!on && other} onCheckedChange={next => onChoose(next ? [...picked.map(({ id }) => id), id] : chosen.filter(other => other !== id))} /></TableCell>
                  <TableCell><button type="button" className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{time(createdAt)}</button></TableCell>
                  {withDataset && <TableCell className="max-w-48 truncate">{datasetId}</TableCell>}
                  <TableCell className="max-w-40 truncate text-muted-foreground">{agentId}</TableCell>
                  <TableCell className="text-muted-foreground">{promptName(experiment, agents.find(({ id }) => id === agentId))}</TableCell>
                  <TableCell className="max-w-40 truncate">{model.modelId}</TableCell>
                  <TableCell className="text-right tabular-nums">{summary.passed}/{summary.total}</TableCell>
                  {scorers.map(scorer => <TableCell key={scorer} className="text-right tabular-nums">{score(averages.get(keyOf(experiment))?.[scorer])}</TableCell>)}
                  <TableCell><span className="flex items-center gap-1.5"><StatusIcon status={stateOf(experiment)} />{experimentStatus(experiment)}{summary.errors > 0 && <span className="text-destructive">{summary.errors} broken</span>}</span></TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </>
  );
}

const keyOf = ({ id, version }: EvalExperimentData): string => `${id}\n${version}`;
type Averages = Readonly<Record<string, number>>;
/** They cannot change for one version of an experiment, so they outlive the page. */
const KNOWN = new WeakMap<BeavoryClient, Map<string, Averages>>();
/** The average of each scorer, by experiment. The server only gives it as a comparison, so each version of an experiment that stands still is asked for once. */
function useAverages(client: BeavoryClient, experiments: readonly EvalExperimentData[]): ReadonlyMap<string, Averages> {
  const known = KNOWN.get(client) ?? new Map<string, Averages>(), [, redraw] = useState(0), failed = useRef(new Set<string>());
  KNOWN.set(client, known);
  const still = experiments.filter(({ status, scorers }) => status !== "running" && scorers.length > 0), latest = useRef(still), keys = still.map(keyOf).join("\n\n");
  latest.current = still;
  useEffect(() => {
    let left = false;
    // One after another: each reads all results of an experiment on the server.
    void (async () => {
      for (const experiment of latest.current) {
        const key = keyOf(experiment), { id } = experiment;
        if (left) return;
        if (known.has(key) || failed.current.has(key)) continue;
        try { known.set(key, averagesOf(await client.evals.experiments.compare(id, id))); if (!left) redraw(count => count + 1); }
        catch { failed.current.add(key); }
      }
    })();
    return () => { left = true; };
  }, [client, known, keys]);
  return known;
}
