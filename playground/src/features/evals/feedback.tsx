import { useCallback, useState } from "react";
import type { BeavoryClient, EvalRunScoreData } from "@beavory/client";
import { ThumbsDownIcon, ThumbsUpIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Confirm, Problem, useAction } from "@/features/evals/parts";
import { usePolled } from "@/hooks/use-polled";

const GOOD = 1, BAD = 0;
/** Under each answer of a chat, so seldom. */
const EVERY_MS = 10 * 60_000;

/** Whether a user of the application gave it, with a comment or a score of their own, and not one of these thumbs. */
export const isByUser = (given: EvalRunScoreData | undefined): given is EvalRunScoreData => given !== undefined && (given.reason !== null || (given.score !== GOOD && given.score !== BAD));

/** Two thumbs for a run. `given` is what it has, `null` until that is known. */
export function Feedback({ client, streamId, given, refresh }: { client: BeavoryClient; streamId: string; given: EvalRunScoreData | undefined | null; refresh: () => Promise<void> }) {
  const { busy, problem, act } = useAction(), [replacing, setReplacing] = useState<number | null>(null);
  const known = given ?? undefined, byUser = isByUser(known);
  const give = async (score: number) => { await client.evals.feedback.create({ streamId, score }); await refresh(); };
  const judge = (label: string, score: number, Icon: typeof ThumbsUpIcon) => (
    <Button variant={known?.score === score ? "secondary" : "ghost"} size="icon-xs" aria-label={label} aria-pressed={known?.score === score} disabled={busy || given === null} onClick={() => { if (byUser) setReplacing(score); else void act(() => give(score)); }}><Icon /></Button>
  );
  return (
    <>
      <span role="group" aria-label="Feedback" className="flex">{judge("Good answer", GOOD, ThumbsUpIcon)}{judge("Bad answer", BAD, ThumbsDownIcon)}</span>
      <Problem>{problem}</Problem>
      {replacing !== null && <Confirm title="Replace this feedback?" text={`A run has one feedback. This one is ${known?.score?.toFixed(2)}${known?.reason ? `, with the comment "${known.reason}"` : ""}, and would be lost.`} action="Replace" onConfirm={() => give(replacing)} onClose={() => setReplacing(null)} />}
    </>
  );
}

/** Reads what the run has by itself. */
export function RunFeedback({ client, agentId, streamId }: { client: BeavoryClient; agentId: string; streamId: string }) {
  // shortcut: one small request for each answer of a chat, until feedback can be read for a whole thread
  const { value, refresh } = usePolled(useCallback(async () => (await client.evals.monitor.scores({ agentId, streamId, scorer: null })).items, [client, agentId, streamId]), EVERY_MS);
  return <Feedback client={client} streamId={streamId} given={value && value[0]} refresh={refresh} />;
}
