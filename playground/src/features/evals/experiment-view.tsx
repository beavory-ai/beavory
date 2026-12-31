import { useCallback, useEffect, useState } from "react";
import type { AgentInfo, BeavoryClient, EvalExperimentData, EvalResultData, JsonValue } from "@beavory/client";
import { FlaskConicalIcon, PlayIcon, SquareIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Choice } from "@/components/choice";
import { isBad, StatusIcon, statusName } from "@/components/marks";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Json } from "@/features/chat/code";
import { JsonFormFields } from "@/features/chat/json-form-fields";
import { Markdown } from "@/features/chat/markdown";
import { experimentStatus, promptName } from "@/features/evals/experiments-table";
import { Field, Note, Problem, Remove, Section, useAction } from "@/features/evals/parts";
import { Split } from "@/features/system/split";
import { usePolled } from "@/hooks/use-polled";
import { answersOf, caseText, promptOf, stateOf, type GivenAnswer } from "@/lib/datasets";
import { duration, time, tokens } from "@/lib/format";
import { describeForm, readForm, type FormValues } from "@/lib/json-form";
import { readSome } from "@/lib/read-all";
import { ALL } from "@/lib/run-list";
import { errorOf } from "@/lib/chat-store";

const PER_PAGE = 50, RETRY_MS = 5_000;
const STATUSES = ["failed", "waiting", "error", "passed"] as const;
const PROMPT = "prompt";
type Status = EvalResultData["status"] | typeof ALL;

/** Every answer of one experiment. */
export function ExperimentView({ client, agents, experimentId, locked, onDataset, onDeleted }: { client: BeavoryClient; agents: readonly AgentInfo[]; experimentId: string; locked: boolean; onDataset: (id: string) => void; onDeleted: () => void }) {
  const [status, setStatus] = useState<Status>(ALL), [limit, setLimit] = useState(PER_PAGE), [picked, setPicked] = useState<string | null>(null);
  const { value: experiment, problem, refresh } = usePolled(useCallback(() => client.evals.experiments.get(experimentId), [client, experimentId]));
  const { page, problem: resultsProblem } = useResults(client, experimentId, experiment?.version, status, limit);
  const { busy, problem: failure, act } = useAction();
  if (!experiment) return problem ? <div className="p-4"><Problem>{problem}</Problem></div> : null;
  const { evals } = client, { summary, scorers } = experiment, results = page?.items, result = results?.find(({ id }) => id === picked), state = stateOf(experiment), running = state === "running";
  const change = (action: () => Promise<unknown>) => act(async () => { await action(); await refresh(); });
  const unfinished = summary.passed + summary.failed < summary.total;
  return (
    <Split title={picked === PROMPT ? "Prompt" : "Result"} id="experiment" locked={locked} size="50%" onClose={() => setPicked(null)} details={
      picked === PROMPT ? <div className="h-full overflow-y-auto p-4 text-sm"><Markdown text={promptOf(experiment.instructions)} /></div>
        : picked === null ? null : result ? <ResultDetails key={result.id} result={result} numbered={experiment.repeat > 1} onAnswer={async answers => { await evals.experiments.answer(experimentId, { resultId: result.id, answers }); await refresh(); }} busy={busy || running} /> : <div className="p-4"><Note>This result is not in the list any more.</Note></div>
    }>
      <div className="flex flex-wrap items-start gap-x-6 gap-y-2 text-xs">
        <Fact label="Status"><span role="status" className="flex items-center gap-1"><StatusIcon status={state} />{experimentStatus(experiment)}</span></Fact>
        <Fact label="Dataset"><Button variant="link" size="xs" className="h-auto p-0" onClick={() => onDataset(experiment.datasetId)}>{experiment.datasetId}</Button></Fact>
        <Fact label="Agent">{experiment.agentId}</Fact>
        <Fact label="Passed">{summary.passed}/{summary.total}</Fact>
        <Fact label="Started">{time(experiment.createdAt)}</Fact>
        <Fact label="Model">{experiment.model.modelId}</Fact>
        <Fact label="Prompt"><Button variant="link" size="xs" className="h-auto p-0" onClick={() => setPicked(PROMPT)}>{promptName(experiment, agents.find(({ id }) => id === experiment.agentId))}</Button></Fact>
        {experiment.repeat > 1 && <Fact label="Repetitions">{experiment.repeat}</Fact>}
        <Fact label="Tokens">{tokens(tokensOf(summary.usage)) || "–"}</Fact>
        {scorers.some(({ judge }) => judge) && <Fact label="Tokens of judges">{tokens(tokensOf(summary.judgeUsage)) || "–"}</Fact>}
        <div className="ml-auto flex items-center gap-1">
          {(running || state === "cut off") && <Button variant="outline" size="sm" disabled={busy} onClick={() => void change(() => evals.experiments.cancel(experimentId))}><SquareIcon />Stop</Button>}
          {!running && (unfinished || state === "cut off") && state !== "cancelled" && <Button variant="outline" size="sm" disabled={busy} title="Runs what is broken, missing or still waits" onClick={() => void change(() => evals.experiments.continue(experimentId))}><PlayIcon />Continue</Button>}
          <Remove what="experiment" warning="Its results go with it. The cases stay." onRemove={async () => { await evals.experiments.delete(experimentId); onDeleted(); }} />
        </div>
      </div>
      <Problem>{failure || problem || resultsProblem}</Problem>
      {experiment.error && <Problem>{`${experiment.error.code}: ${experiment.error.message}`}</Problem>}
      <Choice label="Result" className="self-start" value={status} onChange={value => { setStatus(value as Status); setLimit(PER_PAGE); setPicked(null); }} options={[[ALL, "All results"], ...STATUSES.map(value => [value, resultName(value)] as const)]} />
      {results?.length === 0 && <EmptyState icon={FlaskConicalIcon} title={running ? "The first answers are on their way" : "No results"} />}
      {results && results.length > 0 && (
        <div className="bleed">
          <Table>
            <TableHeader><TableRow><TableHead>Result</TableHead><TableHead>Question</TableHead><TableHead>Answer</TableHead>{scorers.map(({ id }) => <TableHead key={id} className="text-right">{id}</TableHead>)}<TableHead className="text-right">Time</TableHead></TableRow></TableHeader>
            <TableBody>
              {results.map(result => (
                <TableRow key={result.id} data-state={result.id === picked ? "selected" : undefined} className="cursor-pointer" onClick={() => setPicked(result.id === picked ? null : result.id)}>
                  <TableCell><button type="button" aria-expanded={result.id === picked} className={"flex items-center gap-1.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50 " + (isBad(result.status) ? "text-destructive" : "")}><StatusIcon status={result.status} />{resultName(result.status)}</button></TableCell>
                  <TableCell className="max-w-64 truncate">{result.case ? caseText(result.case.input) : "(deleted case)"}{experiment.repeat > 1 && <span className="text-muted-foreground"> #{result.repetition + 1}</span>}</TableCell>
                  <TableCell className="max-w-64 truncate text-muted-foreground">{result.text}</TableCell>
                  {scorers.map(({ id }) => <TableCell key={id} className="text-right tabular-nums">{result.scores.find(({ scorer }) => scorer === id)?.score.toFixed(2) ?? "–"}</TableCell>)}
                  <TableCell className="text-right tabular-nums">{duration(result.durationMs)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {page?.nextCursor && <Button variant="outline" size="sm" className="self-center" onClick={() => setLimit(limit + PER_PAGE)}>Show more</Button>}
    </Split>
  );
}

/** Results change only with the version of their experiment, and are large: they are not read again without one. The ones before stay until the new ones are here. */
function useResults(client: BeavoryClient, experimentId: string, version: number | undefined, status: Status, limit: number) {
  const [page, setPage] = useState<Awaited<ReturnType<typeof readSome<EvalResultData>>> | null>(null), [problem, setProblem] = useState(""), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (version === undefined) return;
    let current = true, retry: ReturnType<typeof setTimeout>;
    readSome(options => client.evals.experiments.results(experimentId, { ...options, ...(status === ALL ? {} : { status }) }), limit).then(
      page => { if (current) { setPage(page); setProblem(""); } },
      error => { if (current) { setProblem(errorOf(error).message); retry = setTimeout(() => setAttempt(count => count + 1), RETRY_MS); } });
    return () => { current = false; clearTimeout(retry); };
  }, [client, experimentId, version, status, limit, attempt]);
  return { page, problem };
}

const resultName = (status: string): string => status === "error" ? "broken" : status === "waiting" ? "needs an answer" : statusName(status);
const tokensOf = ({ metrics }: EvalExperimentData["summary"]["usage"]): number => (metrics.inputTokens.knownTotal ?? 0) + (metrics.outputTokens.knownTotal ?? 0);
function Fact({ label, children }: { label: string; children: React.ReactNode }) { return <div className="flex flex-col gap-0.5"><span className="text-muted-foreground">{label}</span><span className="font-medium tabular-nums">{children}</span></div>; }

const CHECKS = { includes: "Says", excludes: "Does not say", call: "Calls", order: "Calls in this order", notCall: "Does not call" } as const;
/** All of one answer, and what it is scored on. */
export function ResultDetails({ result, busy, numbered, onAnswer }: { result: EvalResultData; busy: boolean; numbered: boolean; onAnswer?: (answers: ReturnType<typeof answersOf>) => Promise<void> }) {
  const { status, text, output, checks, scores, tools, messages, error, waitingFor, repetition } = result, expected = result.case?.expected.answer;
  return (
    <div className="flex h-full min-w-0 flex-col gap-5 overflow-y-auto p-4 text-sm">
      <p className={"flex items-center gap-1.5 font-medium " + (isBad(status) ? "text-destructive" : "")}><StatusIcon status={status} />{resultName(status)}{numbered && <span className="font-normal text-muted-foreground">Repetition {repetition + 1}</span>}</p>
      {error && <Problem>{`${error.code}: ${error.message}`}</Problem>}
      {status === "waiting" && onAnswer && <Answers key={JSON.stringify(waitingFor)} waitingFor={waitingFor} busy={busy} onAnswer={onAnswer} />}
      <Section title="Question"><p className="wrap-anywhere whitespace-pre-wrap">{result.case ? typeof result.case.input === "string" ? result.case.input : caseText(result.case.input) : "The case was deleted before it ran."}</p></Section>
      {(output !== null || text) && <Section title="Answer">{output !== null ? <Json title="Output" value={output} /> : <Markdown text={text} />}</Section>}
      {expected !== undefined && <Section title="Model answer">{typeof expected === "string" ? <Markdown text={expected} /> : <Json title="Model answer" value={expected} />}</Section>}
      {checks.length > 0 && <Section title="Checks"><ul className="flex flex-col gap-1">{checks.map(({ kind, expected, passed }, index) => (
        <li key={index} className="flex items-start gap-1.5"><StatusIcon status={passed ? "passed" : "failed"} label /><span className="min-w-0 wrap-anywhere"><span className="text-muted-foreground">{CHECKS[kind]}</span> {typeof expected === "string" ? expected : <code className="text-xs">{JSON.stringify(expected)}</code>}</span></li>
      ))}</ul></Section>}
      {scores.length > 0 && <Section title="Scores"><ul className="flex flex-col gap-2">{scores.map(({ scorer, score, passed, reason }) => (
        <li key={scorer} className="flex items-start gap-1.5">{passed === null ? <span className="size-4 shrink-0" /> : <StatusIcon status={passed ? "passed" : "failed"} label />}<span className="min-w-0"><span className="font-medium">{scorer}</span> <span className="tabular-nums">{score.toFixed(2)}</span>{reason && <span className="block wrap-anywhere text-muted-foreground">{reason}</span>}</span></li>
      ))}</ul></Section>}
      {tools.length > 0 && <Section title="Tool calls">{tools.map((call, index) => (
        <details key={index} className="rounded-md border px-3 py-2">
          <summary className="cursor-pointer"><StatusIcon status={call.status} label /> <code className="font-mono text-xs">{call.toolName}</code> <span className="text-xs text-muted-foreground">{call.real ? "ran for real" : call.status === "denied" ? "not allowed" : "saved result"}</span></summary>
          <div className="mt-2 flex flex-col gap-2">{messages && <Json title="Arguments" value={call.arguments} />}{call.error === null ? messages ? <Json title="Result" value={call.output} /> : <Note>Its arguments and result were too large to keep.</Note> : <Problem>{call.error}</Problem>}</div>
        </details>
      ))}</Section>}
      {messages ? <details><summary className="cursor-pointer font-medium">Messages</summary><div className="mt-2"><Json title="Messages" value={messages} /></div></details> : status !== "error" && <Note>The messages were too large to keep.</Note>}
    </div>
  );
}

const AS = [["text", "Text"], ["json", "JSON"], ["error", "It failed"]] as const;
/** What the experiment waits for: it does not run the tool and does not decide for a person. */
function Answers({ waitingFor, busy, onAnswer }: { waitingFor: EvalResultData["waitingFor"]; busy: boolean; onAnswer: (answers: ReturnType<typeof answersOf>) => Promise<void> }) {
  const [tools, setTools] = useState<Readonly<Record<number, Extract<GivenAnswer, { as: string }>>>>({}), [forms, setForms] = useState<Readonly<Record<number, FormValues>>>({});
  const { busy: sending, problem, act } = useAction();
  const send = () => act(async () => {
    const given = waitingFor.map((waiting, index): GivenAnswer => waiting.kind === "tool" ? tools[index] ?? { as: "text", text: "" } : { value: readAnswer(waiting.responseJsonSchema, forms[index]) });
    await onAnswer(answersOf(waitingFor, given));
    // The agent may ask the same again.
    setTools({}); setForms({});
  });
  return (
    <form aria-label="Answer" className="flex flex-col gap-4 rounded-lg border p-3" onSubmit={event => { event.preventDefault(); void send(); }}>
      {waitingFor.map((waiting, index) => {
        if (waiting.kind === "tool") {
          const { as, text } = tools[index] ?? { as: "text" as const, text: "" }, set = (next: Partial<{ as: typeof as; text: string }>) => setTools({ ...tools, [index]: { as, text, ...next } });
          return (
            <div key={index} className="flex flex-col gap-2">
              <p>What does <code className="font-mono">{waiting.tool}</code> give for this call?</p>
              <Json title="Arguments" value={waiting.arguments} />
              <Choice label="Kind of result" className="self-start" value={as} onChange={value => set({ as: value as typeof as })} options={AS} />
              <Field label={as === "error" ? "Its error" : "Its result"} mono={as === "json"} rows={3} value={text} onChange={text => set({ text })} />
            </div>
          );
        }
        const form = describeForm(waiting.responseJsonSchema), values = forms[index] ?? {}, set = (values: FormValues) => setForms({ ...forms, [index]: values });
        return (
          <div key={index} className="flex flex-col gap-2">
            <p>{waiting.tool ? <>May it call <code className="font-mono">{waiting.tool}</code>?</> : "The agent asks a person"}</p>
            {waiting.payload !== null && <Json title={waiting.interruption} value={waiting.payload} />}
            {waiting.arguments && <Json title="Arguments" value={waiting.arguments} />}
            {form.kind === "confirm" ? <Choice label="Decision" className="self-start" value={values.value === undefined ? "" : String(values.value)} onChange={value => set(value === "" ? {} : { value: value === "true" })} options={[["", "Choose"], ["true", "Approve"], ["false", "Reject"]]} />
              : <JsonFormFields form={form} values={values} onChange={set} jsonLabel="Answer as JSON" />}
          </div>
        );
      })}
      <Problem>{problem}</Problem>
      <div className="flex items-center justify-between gap-2"><p className="text-xs text-muted-foreground">Saved on the case, so the next experiment does not ask again.</p><Button type="submit" size="sm" disabled={busy || sending}>Save and continue</Button></div>
    </form>
  );
}
function readAnswer(schema: Parameters<typeof describeForm>[0], values: FormValues = {}): JsonValue {
  const form = describeForm(schema);
  if (form.kind === "confirm" && values.value === undefined) throw new Error("Choose Approve or Reject");
  return readForm(form, values);
}
