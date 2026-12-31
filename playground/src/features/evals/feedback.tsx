import { useCallback, useId, useState } from "react";
import type { BeavoryClient, EvalRunScoreData } from "@beavory/client";
import { ThumbsDownIcon, ThumbsUpIcon } from "lucide-react";
import { IconAction } from "@/components/icon-action";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Problem, useAction } from "@/features/evals/parts";
import { usePolled } from "@/hooks/use-polled";

const GOOD = 1, BAD = 0;
/** Under each answer of a chat, so seldom. */
const EVERY_MS = 10 * 60_000;

/** What the server takes. */
const MAX_COMMENT_CHARS = 2_000;

/** Whether it says more than a thumb: a comment, or a score that the application's own page gave. */
export const saysMore = (given: EvalRunScoreData | undefined): given is EvalRunScoreData => given !== undefined && (given.reason !== null || !isThumb(given.score));
const isThumb = (score: number | null): boolean => score === GOOD || score === BAD;

/** Two thumbs for a run, each asks for the details first. `given` is what it has, `null` until that is known. */
export function Feedback({ client, streamId, given, refresh }: { client: BeavoryClient; streamId: string; given: EvalRunScoreData | undefined | null; refresh: () => Promise<void> }) {
  const [giving, setGiving] = useState<number | null>(null);
  const thumb = (score: number, Icon: typeof ThumbsUpIcon) => (
    <IconAction variant={given?.score === score ? "secondary" : "ghost"} label={nameOf(score)} aria-pressed={given?.score === score} disabled={given === null} onClick={() => setGiving(score)}><Icon /></IconAction>
  );
  return (
    <>
      <span role="group" aria-label="Feedback" className="flex">{thumb(GOOD, ThumbsUpIcon)}{thumb(BAD, ThumbsDownIcon)}</span>
      {giving !== null && <Details score={giving} given={given ?? undefined} onClose={() => setGiving(null)}
        onSubmit={async comment => { await client.evals.feedback.create({ streamId, score: giving, ...(comment ? { comment } : {}) }); await refresh(); }} />}
    </>
  );
}
const nameOf = (score: number): string => score === GOOD ? "Good answer" : "Bad answer";

/** A run has one feedback, so it starts with the comment that is there. */
function Details({ score, given, onSubmit, onClose }: { score: number; given: EvalRunScoreData | undefined; onSubmit: (comment: string) => Promise<void>; onClose: () => void }) {
  const { busy, problem, act } = useAction(), [comment, setComment] = useState(given?.reason ?? ""), id = useId();
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <form className="flex flex-col gap-4" onSubmit={event => { event.preventDefault(); void act(async () => { await onSubmit(comment.trim()); onClose(); }); }}>
          <DialogHeader>
            <DialogTitle>{nameOf(score)}</DialogTitle>
            {given && !isThumb(given.score) && <DialogDescription>Replaces the score {given.score?.toFixed(2)}.</DialogDescription>}
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor={id}>Please provide details: (optional)</Label>
            <Textarea id={id} autoFocus maxLength={MAX_COMMENT_CHARS} className="max-h-60 min-h-24" value={comment} onChange={event => setComment(event.target.value)} />
          </div>
          <Problem>{problem}</Problem>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>Submit</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Reads what the run has by itself. */
export function RunFeedback({ client, agentId, streamId }: { client: BeavoryClient; agentId: string; streamId: string }) {
  // shortcut: one small request for each answer of a chat, until feedback can be read for a whole thread
  const { value, refresh } = usePolled(useCallback(async () => (await client.evals.monitor.scores({ agentId, streamId, scorer: null })).items, [client, agentId, streamId]), EVERY_MS);
  return <Feedback client={client} streamId={streamId} given={value && value[0]} refresh={refresh} />;
}
