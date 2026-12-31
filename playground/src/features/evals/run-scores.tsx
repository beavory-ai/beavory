import { useCallback, useState } from "react";
import type { BeavoryClient, EvalCaseData } from "@beavory/client";
import { DatabaseIcon } from "lucide-react";
import { StatusIcon } from "@/components/marks";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Feedback, saysMore } from "@/features/evals/feedback";
import { Problem, useAction } from "@/features/evals/parts";
import { usePolled } from "@/hooks/use-polled";
import { useScorers } from "@/hooks/use-scorers";
import { readAll } from "@/lib/read-all";
import type { Route } from "@/lib/route";

const EVERY_MS = 30_000;

interface Props { client: BeavoryClient; agentId: string; streamId: string; show: (route: Route) => void }

/** What scorers and people thought of a run, and the way to make it a case. Nothing on a server without evals. */
export function RunScores(props: Props) { return useScorers(props.client).value?.scorers ? <Scores {...props} /> : null; }

function Scores({ client, agentId, streamId, show }: Props) {
  const { evals } = client, { busy, problem, act } = useAction(), [added, setAdded] = useState<EvalCaseData | null>(null);
  const { value: scores, problem: scoresProblem, refresh } = usePolled(useCallback(() => readAll(options => evals.monitor.scores({ agentId, streamId, ...options })), [evals, agentId, streamId]), EVERY_MS);
  const { value: datasets, problem: datasetsProblem } = usePolled(useCallback(() => readAll(options => evals.datasets.list({ agentId, ...options })), [evals, agentId]), EVERY_MS);
  /** Whose reason is shown. */
  const [open, setOpen] = useState<string | null>(null);
  const given = scores?.find(({ scorer }) => scorer === null);
  const shown = scores?.filter(score => score.scorer !== null || saysMore(given)), reasonOf = shown?.find(({ id }) => id === open);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" size="xs" disabled={busy}><DatabaseIcon />Add to dataset</Button>} />
        <DropdownMenuContent align="start">
          {datasets?.map(({ id }) => <DropdownMenuItem key={id} onClick={() => void act(async () => setAdded(await evals.cases.createFromRun({ datasetId: id, streamId })))}>{id}</DropdownMenuItem>)}
          <DropdownMenuItem onClick={() => show({ page: "datasets", datasetId: null })}>{datasets?.length === 0 ? "This agent has no dataset. Create one" : "All datasets"}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {added && <Button variant="link" size="xs" className="px-0" onClick={() => show({ page: "datasets", datasetId: added.datasetId })}>Added to {added.datasetId}</Button>}
      <span className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        {shown?.map(({ id, scorer, score, passed, reason, error }) => (
          <Button key={id} variant="ghost" size="xs" className="px-1 font-normal" aria-expanded={id === open} disabled={!error && !reason} onClick={() => setOpen(id === open ? null : id)}>{(error || passed !== null) && <StatusIcon status={error ? "error" : passed ? "passed" : "failed"} label />}{scorer ?? "feedback"} <span className="tabular-nums">{score?.toFixed(2)}</span></Button>
        ))}
        <Feedback client={client} streamId={streamId} given={scores && given} refresh={refresh} />
      </span>
      {reasonOf && <p className="w-full text-xs wrap-anywhere text-muted-foreground">{reasonOf.error?.message ?? reasonOf.reason}</p>}
      <Problem>{problem || scoresProblem || datasetsProblem}</Problem>
    </>
  );
}
