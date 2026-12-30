import { useCallback, useState } from "react";
import type { BeavoryClient, EvalCaseData } from "@beavory/client";
import { DatabaseIcon, ThumbsDownIcon, ThumbsUpIcon } from "lucide-react";
import { StatusIcon } from "@/components/marks";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { datasetRoute } from "@/features/datasets/datasets-page";
import { Problem, useAction } from "@/features/datasets/parts";
import { usePolled } from "@/hooks/use-polled";
import { useScorers } from "@/hooks/use-scorers";
import { readAll } from "@/lib/read-all";
import type { Route } from "@/lib/route";

const EVERY_MS = 30_000, GOOD = 1, BAD = 0;

interface Props { client: BeavoryClient; agentId: string; streamId: string; show: (route: Route) => void }

/** What scorers and people thought of a run, and the way to make it a case. Nothing on a server without evals. */
export function RunScores(props: Props) { return useScorers(props.client).value?.scorers ? <Scores {...props} /> : null; }

function Scores({ client, agentId, streamId, show }: Props) {
  const { evals } = client, { busy, problem, act } = useAction(), [added, setAdded] = useState<EvalCaseData | null>(null);
  const { value: scores, refresh } = usePolled(useCallback(() => readAll(options => evals.monitor.scores({ agentId, streamId, ...options })), [evals, agentId, streamId]), EVERY_MS);
  const { value: datasets } = usePolled(useCallback(() => readAll(options => evals.datasets.list({ agentId, ...options })), [evals, agentId]), EVERY_MS);
  const feedback = scores?.find(({ scorer }) => scorer === null)?.score;
  const judge = (label: string, score: number, Icon: typeof ThumbsUpIcon) => (
    <Button variant={feedback === score ? "secondary" : "ghost"} size="icon-xs" aria-label={label} aria-pressed={feedback === score} disabled={busy} onClick={() => void act(async () => { await evals.feedback.create({ streamId, score }); await refresh(); })}><Icon /></Button>
  );
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" size="xs" disabled={busy}><DatabaseIcon />Add to dataset</Button>} />
        <DropdownMenuContent align="start">
          {datasets?.map(({ id }) => <DropdownMenuItem key={id} onClick={() => void act(async () => setAdded(await evals.cases.createFromRun({ datasetId: id, streamId })))}>{id}</DropdownMenuItem>)}
          <DropdownMenuItem onClick={() => show(datasetRoute(null))}>{datasets?.length ? "All datasets" : "This agent has no dataset. Create one"}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {added && <Button variant="link" size="xs" className="px-0" onClick={() => show(datasetRoute(added.datasetId))}>Added to {added.datasetId}</Button>}
      <span className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        {scores?.filter(({ scorer }) => scorer !== null).map(({ id, scorer, score, passed, reason, error }) => (
          <span key={id} title={error?.message ?? reason ?? undefined} className="flex items-center gap-1">{(error || passed !== null) && <StatusIcon status={error ? "error" : passed ? "passed" : "failed"} label />}{scorer} <span className="tabular-nums">{score?.toFixed(2)}</span></span>
        ))}
        <span role="group" aria-label="Feedback" className="flex">{judge("Good answer", GOOD, ThumbsUpIcon)}{judge("Bad answer", BAD, ThumbsDownIcon)}</span>
      </span>
      <Problem>{problem}</Problem>
    </>
  );
}
