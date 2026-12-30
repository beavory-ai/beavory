import { useCallback } from "react";
import type { BeavoryClient } from "@beavory/client";
import { ScaleIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Note, Problem, type Scorers, WithEvals } from "@/features/evals/parts";
import { usePolled } from "@/hooks/use-polled";
import { readAll } from "@/lib/read-all";
import type { Route } from "@/lib/route";

const EVERY_MS = 60_000;

/** What gives an answer its score. The code defines them, so there is nothing to change here. */
export function ScorersPage({ client, show }: { client: BeavoryClient; show: (route: Route) => void }) {
  return <WithEvals client={client}>{scorers => <ScorerTable client={client} scorers={scorers} show={show} />}</WithEvals>;
}

function ScorerTable({ client, scorers, show }: { client: BeavoryClient; scorers: Scorers; show: (route: Route) => void }) {
  const { value: datasets, problem } = usePolled(useCallback(() => readAll(options => client.evals.datasets.list(options)), [client]), EVERY_MS);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-sm">
      <p className="text-muted-foreground">A scorer gives an answer a score from 0 to 1. One without a number to pass from decides by yes or no, or only informs. Change them in your code, and choose them in each dataset.</p>
      <Problem>{problem}</Problem>
      {scorers.length === 0 ? <EmptyState icon={ScaleIcon} title="No scorers yet">Add them with <code>new Evals({"{ scorers }"})</code>. The checks of each case count without them.</EmptyState> : (
        <div className="bleed">
          <Table>
            <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Scored by</TableHead><TableHead>Passes from</TableHead><TableHead>What it looks for</TableHead><TableHead>Used by</TableHead></TableRow></TableHeader>
            <TableBody>
              {scorers.map(({ id, min, judge }) => (
                <TableRow key={id}>
                  <TableCell className="align-top font-medium">{id}</TableCell>
                  <TableCell className="align-top">{judge ? judge.model.modelId : "Code"}</TableCell>
                  <TableCell className="align-top tabular-nums">{min ?? "–"}</TableCell>
                  <TableCell className="max-w-xl align-top wrap-anywhere whitespace-pre-wrap text-muted-foreground">{judge?.criteria ?? "–"}</TableCell>
                  <TableCell className="align-top"><span className="flex flex-wrap gap-x-3">{datasets?.filter(dataset => dataset.scorers.includes(id)).map(dataset => <Button key={dataset.id} variant="link" size="xs" className="h-auto p-0" onClick={() => show({ page: "datasets", datasetId: dataset.id })}>{dataset.id}</Button>)}</span></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
