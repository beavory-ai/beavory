import { useCallback, useState } from "react";
import type { BeavoryClient, EvalComparisonData, EvalResultData } from "@beavory/client";
import { FlaskConicalIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Note, Problem } from "@/features/evals/parts";
import { ResultDetails } from "@/features/evals/experiment-view";
import { usePolled } from "@/hooks/use-polled";
import { caseText, compareRows, PASSED, type Change } from "@/lib/datasets";
import { duration, time } from "@/lib/format";
import { readAll } from "@/lib/read-all";

/** Both have ended most of the time; an answer to a waiting case still changes them. */
const EVERY_MS = 60_000;
const CHANGES: Readonly<Record<Change, readonly [text: string, color: string]>> = {
  worse: ["worse", "text-destructive"], better: ["passes more often", "text-success"], same: ["passes as often", "text-muted-foreground"],
  changed: ["the case changed", "text-muted-foreground"], unfinished: ["not finished", "text-warning"], added: ["only in the newer", "text-muted-foreground"], removed: ["only in the baseline", "text-muted-foreground"],
};
const VERDICTS = { better: ["Better", "text-success"], worse: ["Worse", "text-destructive"], unclear: ["May be chance", "text-muted-foreground"] } as const;
type Criterion = EvalComparisonData["criteria"][number]["criterion"];
const shown = (criterion: Criterion, value: number): string => criterion === PASSED ? Math.round(value * 100) + "%" : value.toFixed(2);

/** Two experiments of one dataset, case by case. */
export function CompareView({ client, baselineId, experimentId }: { client: BeavoryClient; baselineId: string; experimentId: string }) {
  const [open, setOpen] = useState<string | null>(null);
  const { value, problem } = usePolled(useCallback(async () => {
    const { experiments } = client.evals, all = (id: string) => readAll(options => experiments.results(id, options));
    const [comparison, before, after, old, now] = await Promise.all([experiments.compare(baselineId, experimentId), experiments.get(baselineId), experiments.get(experimentId), all(baselineId), all(experimentId)]);
    return { rows: compareRows(comparison), comparison, before, after, old: byCase(old), now: byCase(now) };
  }, [client, baselineId, experimentId]), EVERY_MS);
  if (!value) return problem ? <div className="p-4"><Problem>{problem}</Problem></div> : null;
  const { rows, comparison: { criteria, durationMs, results }, before, after, old, now } = value;
  const each = (side: "baseline" | "experiment") => results[side] ? duration(durationMs[side] / results[side]) : "–";
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 text-sm">
      <Problem>{problem}</Problem>
      <div className="bleed">
        <Table>
          <TableHeader><TableRow><TableHead>{after.datasetId}</TableHead><TableHead className="text-right">Baseline, {time(before.createdAt)}</TableHead><TableHead className="text-right">Newer, {time(after.createdAt)}</TableHead><TableHead>Verdict</TableHead></TableRow></TableHeader>
          <TableBody>
            {criteria.map(({ criterion, baseline, experiment, verdict }) => (
              <TableRow key={criterion}>
                <TableCell className="font-medium">{criterion}</TableCell><TableCell className="text-right tabular-nums">{shown(criterion, baseline)}</TableCell><TableCell className="text-right tabular-nums">{shown(criterion, experiment)}</TableCell>
                <TableCell className={verdict ? VERDICTS[verdict][1] : "text-muted-foreground"}>{verdict ? VERDICTS[verdict][0] : "The scorers changed"}</TableCell>
              </TableRow>
            ))}
            <TableRow><TableCell className="font-medium">Time of an answer</TableCell><TableCell className="text-right tabular-nums">{each("baseline")}</TableCell><TableCell className="text-right tabular-nums">{each("experiment")}</TableCell><TableCell /></TableRow>
            <TableRow><TableCell className="font-medium">Model</TableCell><TableCell className="text-right">{before.model.modelId}</TableCell><TableCell className="text-right">{after.model.modelId}</TableCell><TableCell /></TableRow>
          </TableBody>
        </Table>
      </div>
      {rows.length === 0 && <EmptyState icon={FlaskConicalIcon} title="These experiments have no cases in common" />}
      {rows.length > 0 && (
        <div className="bleed">
          <Table className="min-w-3xl table-fixed">
            <TableHeader><TableRow><TableHead className="w-36">Change</TableHead><TableHead className="w-1/4">Question</TableHead><TableHead>Baseline</TableHead><TableHead>Newer</TableHead></TableRow></TableHeader>
            <TableBody>
              {rows.map(({ caseId, change, toolResultsDiffer, criteria }) => {
                const left = old.get(caseId) ?? [], right = now.get(caseId) ?? [], asked = [...right, ...left].find(result => result.case)?.case, expanded = open === caseId;
                const side = (which: "baseline" | "experiment", results: readonly EvalResultData[]) => (
                  <TableCell className="align-top whitespace-normal">
                    <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground tabular-nums">{Object.entries(criteria).map(([criterion, spreads]) => <span key={criterion}>{criterion} {shown(criterion, spreads[which].average)}</span>)}</p>
                    <p className="line-clamp-3 wrap-anywhere">{results[0]?.text}</p>
                  </TableCell>
                );
                return [
                  <TableRow key={caseId} className="cursor-pointer" onClick={() => setOpen(expanded ? null : caseId)}>
                    <TableCell className="align-top whitespace-normal"><button type="button" aria-expanded={expanded} className={"rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50 " + CHANGES[change][1]}>{CHANGES[change][0]}</button>{toolResultsDiffer && <span className="block text-xs text-muted-foreground">Tools gave other results</span>}</TableCell>
                    <TableCell className="align-top whitespace-normal"><p className="line-clamp-3 wrap-anywhere">{asked ? caseText(asked.input) : caseId}</p></TableCell>
                    {side("baseline", left)}{side("experiment", right)}
                  </TableRow>,
                  expanded && (
                    <TableRow key={caseId + " details"} className="hover:bg-transparent"><TableCell colSpan={4} className="p-0 whitespace-normal">
                      <div className="grid grid-cols-2 divide-x">{[left, right].map((results, index) => <div key={index} className="flex min-w-0 flex-col divide-y">{results.length ? results.map(result => <ResultDetails key={result.id} result={result} numbered={results.length > 1} busy />) : <div className="p-4"><Note>No result.</Note></div>}</div>)}</div>
                    </TableCell></TableRow>
                  ),
                ];
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

function byCase(results: readonly EvalResultData[]): ReadonlyMap<string, readonly EvalResultData[]> {
  const cases = new Map<string, EvalResultData[]>();
  for (const result of results) cases.set(result.caseId, [...cases.get(result.caseId) ?? [], result]);
  return cases;
}
