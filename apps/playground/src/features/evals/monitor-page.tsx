import { useCallback, useState } from "react";
import type { AgentInfo, BeavoryClient, EvalRunScoreData } from "@beavory/client";
import { GaugeIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Choice } from "@/components/choice";
import { StatusIcon } from "@/components/marks";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Note, Problem, type Scorers, Section, WithEvals } from "@/features/evals/parts";
import { NotStored } from "@/features/system/not-stored";
import { Split } from "@/features/system/split";
import { usePolled } from "@/hooks/use-polled";
import { time, tokens } from "@/lib/format";
import { readSome } from "@/lib/read-all";
import type { MonitorFilter, Route } from "@/lib/route";
import { lastDays, scoreRows, type ScoreRow } from "@/lib/scores";

const EVERY_MS = 60_000, PER_PAGE = 50, PANEL_SIZE = 416;
const PERIODS = { "7": "Last 7 days", "30": "Last 30 days", "90": "Last 90 days" } as const;
const ALL = "all", FEEDBACK = "feedback", FAILED = "failed", PASSED = "passed", BY = "by ";
const nameOf = (scorer: string | null): string => scorer ?? "Users' feedback";
const decimal = (score: number | null): string => score === null ? "–" : score.toFixed(2);

interface Props { client: BeavoryClient; agents: readonly AgentInfo[]; filter: MonitorFilter | undefined; locked: boolean; show: (route: Route) => void }

/** How the agents did with real users. */
export function MonitorPage(props: Props) {
  const { client, agents, filter } = props, stored = agents.filter(({ links }) => links.sessions !== undefined).map(({ id }) => id), agentId = filter?.agent ?? stored[0];
  return <WithEvals client={client}>{scorers => agentId === undefined ? <div className="p-4 text-sm"><NotStored agents={agents} /></div> : <Monitor {...props} agentId={agentId} agentIds={stored} scorers={scorers} />}</WithEvals>;
}

function Monitor({ client, agentId, agentIds, filter = {}, scorers, locked, show }: Props & { agentId: string; agentIds: readonly string[]; scorers: Scorers }) {
  const { monitor } = client.evals, period = filter.period && filter.period in PERIODS ? filter.period : "7", scorer = filter.scorer ?? ALL, passed = filter.result ?? ALL;
  const [limit, setLimit] = useState(PER_PAGE), [picked, setPicked] = useState<EvalRunScoreData | null>(null);
  const { value: rows, problem } = usePolled(useCallback(async () => {
    const days = lastDays(Number(period));
    return scoreRows(await monitor.summary({ agentId, since: days[0]! + "T00:00:00.000Z" }), days);
  }, [monitor, agentId, period]), EVERY_MS);
  const { value: latest, problem: latestProblem } = usePolled(useCallback(() => readSome(options => monitor.scores({
    agentId, ...options, ...(scorer === ALL ? {} : { scorer: scorer === FEEDBACK ? null : scorer.slice(BY.length) }), ...(passed === ALL ? {} : { passed: passed === PASSED }),
  }), limit), [monitor, agentId, scorer, passed, limit]), EVERY_MS);
  /** In the address, so that Back finds it again. */
  const choose = (key: keyof MonitorFilter) => (value: string) => { setLimit(PER_PAGE); setPicked(null); show({ page: "monitor", filter: { ...filter, [key]: value } }); };
  // One that the code no longer has may still have scores.
  const names = [...new Set([...scorers.map(({ id }) => id), ...(rows ?? []).flatMap(({ scorer }) => scorer ?? []), ...(scorer.startsWith(BY) ? [scorer.slice(BY.length)] : [])])];
  return (
    <Split title="Score" id="monitor" size={PANEL_SIZE} locked={locked} onClose={() => setPicked(null)} details={picked?.agentId === agentId && <ScoreDetails score={picked} onOpen={() => show({ page: "agents", agentId, threadId: picked.threadId })} />}>
      <div className="flex flex-wrap items-center gap-2"><Choice label="Agent" value={agentId} onChange={choose("agent")} options={agentIds.map(id => [id, id])} /><Choice label="Period" value={period} onChange={choose("period")} options={Object.entries(PERIODS)} /></div>
      <Problem>{problem || latestProblem}</Problem>
      {rows?.length === 0 && <EmptyState icon={GaugeIcon} title="No scores in this time">Real runs are scored when your code calls <code>evals.monitor.run({"{ agentId, scorers }"})</code>, for example with a timer, for an agent that is in <code>new Evals({"{ agents }"})</code>. Feedback comes from your own page, or from Traces.</EmptyState>}
      {rows && rows.length > 0 && (
        <Section title="Scores by day">
          <div className="bleed">
            <Table>
              <TableHeader><TableRow><TableHead>Scorer</TableHead><TableHead className="text-right">Average</TableHead><TableHead className="text-right">Failed</TableHead><TableHead className="text-right">Scores</TableHead><TableHead className="text-right">Broken</TableHead><TableHead>Average of each day, from 0 to 1</TableHead></TableRow></TableHeader>
              <TableBody>
                {rows.map(row => (
                  <TableRow key={row.scorer ?? ""}>
                    <TableCell className="font-medium">{nameOf(row.scorer)}</TableCell>
                    <TableCell className="text-right tabular-nums">{decimal(row.average)}</TableCell>
                    <TableCell className={"text-right tabular-nums" + (row.failed ? " text-destructive" : "")}>{tokens(row.failed)}</TableCell>
                    <TableCell className="text-right tabular-nums">{tokens(row.count)}</TableCell>
                    <TableCell className={"text-right tabular-nums" + (row.errors ? " text-destructive" : "")}>{tokens(row.errors)}</TableCell>
                    <TableCell className="w-1/2"><Days days={row.days} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <p className="text-xs text-muted-foreground">Days are in UTC, by when the run started.</p>
        </Section>
      )}
      <Section title="Latest scores">
        <div className="flex flex-wrap gap-2">
          <Choice label="Scorer" value={scorer} onChange={choose("scorer")} options={[[ALL, "All scorers"], ...names.map(id => [BY + id, id] as const), [FEEDBACK, nameOf(null)]]} />
          <Choice label="Result" value={passed} onChange={choose("result")} options={[[ALL, "Any result"], [FAILED, "Failed"], [PASSED, "Passed"]]} />
        </div>
        {latest?.items.length === 0 && <Note>No scores.</Note>}
        {latest && latest.items.length > 0 && (
          <div className="bleed">
            <Table>
              <TableHeader><TableRow><TableHead>Run started</TableHead><TableHead>Scorer</TableHead><TableHead className="text-right">Score</TableHead><TableHead>Reason</TableHead></TableRow></TableHeader>
              <TableBody>
                {latest.items.map(score => (
                  <TableRow key={score.id} data-state={score.id === picked?.id ? "selected" : undefined} className="cursor-pointer" onClick={() => setPicked(score.id === picked?.id ? null : score)}>
                    <TableCell><button type="button" aria-expanded={score.id === picked?.id} className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{time(score.ranAt)}</button></TableCell>
                    <TableCell>{nameOf(score.scorer)}</TableCell>
                    <TableCell className="text-right tabular-nums"><span className="inline-flex items-center gap-1.5"><Mark score={score} />{decimal(score.score)}</span></TableCell>
                    <TableCell className="max-w-md truncate text-muted-foreground">{score.error?.message ?? score.reason}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {latest?.nextCursor && <Button variant="outline" size="sm" className="self-center" onClick={() => setLimit(limit + PER_PAGE)}>Show more</Button>}
      </Section>
    </Split>
  );
}

const Mark = ({ score: { error, passed } }: { score: EvalRunScoreData }) => error || passed !== null ? <StatusIcon status={error ? "error" : passed ? "passed" : "failed"} label /> : null;

/** A column for each day; a day without scores has none. */
function Days({ days }: { days: ScoreRow["days"] }) {
  const text = ({ day, average, count }: ScoreRow["days"][number]) => `${day}: ${average === null ? "no scores" : `${average.toFixed(2)}, ${count} ${count === 1 ? "score" : "scores"}`}`;
  return (
    <div role="img" aria-label={days.filter(({ average }) => average !== null).map(text).join("; ")} className="flex h-9 border-b">
      {days.map(day => (
        <Tooltip key={day.day}>
          <TooltipTrigger render={<div />} className="flex h-full min-w-0 flex-1 items-end justify-center hover:bg-muted">
            {day.average !== null && <div className="min-h-0.5 w-3/5 max-w-5 rounded-t-sm bg-muted-foreground" style={{ height: day.average * 100 + "%" }} />}
          </TooltipTrigger>
          <TooltipContent>{text(day)}</TooltipContent>
        </Tooltip>
      ))}
    </div>
  );
}

function ScoreDetails({ score, onOpen }: { score: EvalRunScoreData; onOpen: () => void }) {
  return (
    <div className="flex h-full flex-col items-start gap-4 overflow-y-auto p-4 text-sm">
      <p className="flex items-center gap-1.5 font-medium"><Mark score={score} />{nameOf(score.scorer)} <span className="tabular-nums">{decimal(score.score)}</span></p>
      <p className="text-muted-foreground">Run of {time(score.ranAt)}</p>
      {score.error ? <Problem>{`${score.error.code}: ${score.error.message}`}</Problem> : score.reason ? <p className="wrap-anywhere whitespace-pre-wrap">{score.reason}</p> : <Note>No reason was given.</Note>}
      <Button variant="outline" size="sm" onClick={onOpen}>Open the chat</Button>
    </div>
  );
}
