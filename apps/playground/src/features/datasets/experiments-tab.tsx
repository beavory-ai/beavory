import { useCallback, useEffect, useState } from "react";
import type { AgentInfo, BeavoryClient, EvalExperimentData } from "@beavory/client";
import { StatusIcon, statusName } from "@/components/marks";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { datasetRoute } from "@/features/datasets/datasets-page";
import { Empty, Problem } from "@/features/datasets/parts";
import { usePolled } from "@/hooks/use-polled";
import { averagesOf, samePrompt } from "@/lib/datasets";
import { time } from "@/lib/format";
import type { Route } from "@/lib/route";

const PER_PAGE = 20;
const score = (value: number | undefined): string => value === undefined ? "–" : value.toFixed(2);
export const experimentStatus = ({ status, summary: { waiting } }: EvalExperimentData): string => status === "waiting" ? `needs ${waiting} ${waiting === 1 ? "answer" : "answers"}` : statusName(status);
export const promptName = (experiment: EvalExperimentData, agent: AgentInfo | undefined): string => agent && samePrompt(experiment.instructions, agent.instructions) ? "the agent's" : "another";

export function ExperimentsTable({ client, agent, datasetId, show }: { client: BeavoryClient; agent: AgentInfo | undefined; datasetId: string; show: (route: Route) => void }) {
  const [limit, setLimit] = useState(PER_PAGE), [chosen, setChosen] = useState<readonly string[]>([]);
  const { value: page, problem } = usePolled(useCallback(() => client.evals.experiments.list({ datasetId, limit }), [client, datasetId, limit]));
  const experiments = page?.items, averages = useAverages(client, experiments), scorers = [...new Set(experiments?.flatMap(({ scorers }) => scorers.map(({ id }) => id)))].sort();
  // One that was deleted elsewhere cannot be compared.
  const picked = experiments?.filter(({ id }) => chosen.includes(id)) ?? [];
  const compare = () => {
    const [baseline, experiment] = [...picked].sort((a, b) => a.createdAt < b.createdAt ? -1 : 1);
    show(datasetRoute(datasetId, "experiments", experiment!.id, baseline!.id));
  };
  return (
    <>
      <Problem>{problem}</Problem>
      {experiments?.length === 0 && <Empty>No experiments yet. Run experiment asks the agent every case and scores the answers.</Empty>}
      {experiments && experiments.length > 0 && (
        <>
          <div className="flex items-center gap-2"><Button variant="outline" size="sm" disabled={picked.length !== 2} onClick={compare}>Compare</Button><p className="text-xs text-muted-foreground">{picked.length === 2 ? "The older one is the baseline." : "Tick two to compare them."}</p></div>
          <div className="min-w-0 rounded-lg border">
            <Table>
              <TableHeader className="bg-muted/50"><TableRow>
                <TableHead className="w-8"><span className="sr-only">Compare</span></TableHead><TableHead>Started</TableHead><TableHead>Prompt</TableHead><TableHead>Model</TableHead><TableHead className="text-right">Passed</TableHead>
                {scorers.map(id => <TableHead key={id} className="text-right">{id}</TableHead>)}<TableHead>Status</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {experiments.map(experiment => {
                  const { id, createdAt, model, summary, status } = experiment, on = chosen.includes(id);
                  return (
                    <TableRow key={id} className="cursor-pointer" onClick={() => show(datasetRoute(datasetId, "experiments", id))}>
                      <TableCell onClick={event => event.stopPropagation()}><Checkbox aria-label={`Compare the experiment of ${time(createdAt)}`} checked={on} disabled={!on && picked.length === 2} onCheckedChange={next => setChosen(next ? [...picked.map(({ id }) => id), id] : chosen.filter(other => other !== id))} /></TableCell>
                      <TableCell><button type="button" className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{time(createdAt)}</button></TableCell>
                      <TableCell className="text-muted-foreground">{promptName(experiment, agent)}</TableCell>
                      <TableCell className="max-w-40 truncate">{model.modelId}</TableCell>
                      <TableCell className="text-right tabular-nums">{summary.passed}/{summary.total}</TableCell>
                      {scorers.map(scorer => <TableCell key={scorer} className="text-right tabular-nums">{score(averages.get(keyOf(experiment))?.[scorer])}</TableCell>)}
                      <TableCell><span className="flex items-center gap-1.5"><StatusIcon status={status} />{experimentStatus(experiment)}{summary.errors > 0 && <span className="text-destructive">{summary.errors} broken</span>}</span></TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          {page?.nextCursor && <Button variant="outline" size="sm" className="self-center" onClick={() => setLimit(limit + PER_PAGE)}>Show more</Button>}
        </>
      )}
    </>
  );
}

const keyOf = ({ id, version }: EvalExperimentData): string => `${id}\n${version}`;
/** The average of each scorer, by experiment. The server only gives it as a comparison, so each version of an experiment that stands still is asked for once. */
function useAverages(client: BeavoryClient, experiments: readonly EvalExperimentData[] | undefined): ReadonlyMap<string, Readonly<Record<string, number>>> {
  const [averages, setAverages] = useState<ReadonlyMap<string, Readonly<Record<string, number>>>>(new Map()), [asked] = useState(() => new Set<string>());
  useEffect(() => {
    const wanted = (experiments ?? []).filter(experiment => experiment.status !== "running" && experiment.scorers.length > 0 && !asked.has(keyOf(experiment)));
    for (const experiment of wanted) asked.add(keyOf(experiment));
    // One after another: each reads all results of an experiment on the server.
    void (async () => {
      for (const experiment of wanted) {
        const { id } = experiment;
        try { const found = averagesOf(await client.evals.experiments.compare(id, id)); setAverages(now => new Map(now).set(keyOf(experiment), found)); }
        catch { asked.delete(keyOf(experiment)); }
      }
    })();
  }, [client, experiments, asked]);
  return averages;
}
