import { useEffect, useState } from "react";
import type { BeavoryClient, EvalCaseData, JsonObject } from "@beavory/client";
import { DatabaseIcon, XIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Json } from "@/features/chat/code";
import { Field, Note, PanelForm, Problem, Remove, Section, useAction, useUnsaved } from "@/features/evals/parts";
import { caseText, expectedForm, parseJson, readExpected, withoutEach, type ExpectedForm } from "@/lib/datasets";
import { time } from "@/lib/format";

/** How many checks a case has, by what they look at. */
function checksText({ includes = [], excludes = [], calls = [], notCalls = [], answer }: EvalCaseData["expected"]): string {
  const texts = includes.length + excludes.length, tools = calls.length + notCalls.length;
  return [texts && `${texts} on the text`, tools && `${tools} on tools`, answer !== undefined && "model answer"].filter(Boolean).join(", ") || "–";
}

export function CasesTable({ cases, picked, onPick }: { cases: readonly EvalCaseData[]; picked: string | null; onPick: (id: string) => void }) {
  if (!cases.length) return <EmptyState icon={DatabaseIcon} title="No cases yet">Write one with New case, or open a run in Traces and choose Add to dataset.</EmptyState>;
  return (
    <div className="bleed">
      <Table>
        <TableHeader><TableRow><TableHead>Question</TableHead><TableHead>Checks</TableHead><TableHead className="text-right">Saved answers</TableHead><TableHead>Changed</TableHead></TableRow></TableHeader>
        <TableBody>
          {cases.map(({ id, input, expected, toolResults, approvals, updatedAt }) => (
            <TableRow key={id} data-state={id === picked ? "selected" : undefined} className="cursor-pointer" onClick={() => onPick(id)}>
              <TableCell className="max-w-md"><button type="button" aria-expanded={id === picked} className="max-w-full truncate rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{caseText(input) || "(empty)"}</button></TableCell>
              <TableCell className="text-muted-foreground">{checksText(expected)}</TableCell>
              <TableCell className="text-right tabular-nums">{toolResults.length + approvals.length || "–"}</TableCell>
              <TableCell className="text-muted-foreground">{time(updatedAt)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/** The fields of a case as they are shown. */
const fieldsOf = (evalCase?: EvalCaseData) => ({
  input: !evalCase ? "" : typeof evalCase.input === "string" ? evalCase.input : JSON.stringify(evalCase.input, null, 2),
  context: evalCase?.context ? JSON.stringify(evalCase.context, null, 2) : "", expected: expectedForm(evalCase?.expected ?? {}),
});

/** A new case, or one that is changed. */
export function CaseForm({ client, datasetId, evalCase, onSaved, onDone }: { client: BeavoryClient; datasetId: string; evalCase?: EvalCaseData; onSaved: () => Promise<void>; onDone: () => void }) {
  /** The case as the form shows it. `evalCase` goes on changing: an experiment saves answers to it, and other people edit it. */
  const [opened, setOpened] = useState(evalCase), [fields, setFields] = useState(fieldsOf(evalCase)), [takenOff, setTakenOff] = useState<readonly object[]>([]);
  const { input, context, expected } = fields, was = fieldsOf(opened), asMessages = opened !== undefined && typeof opened.input !== "string", asJson = opened?.expected.answer !== undefined && typeof opened.expected.answer !== "string";
  const changed = JSON.stringify(fields) !== JSON.stringify(was) || takenOff.length > 0, { busy, problem, act } = useAction();
  const toolResults = withoutEach(evalCase?.toolResults ?? [], takenOff), approvals = withoutEach(evalCase?.approvals ?? [], takenOff), takeOff = (item: object) => setTakenOff([...takenOff, item]);
  const set = (key: keyof ExpectedForm) => (value: string) => setFields({ ...fields, expected: { ...expected, [key]: value } });
  const show = (evalCase: EvalCaseData) => { setOpened(evalCase); setFields(fieldsOf(evalCase)); setTakenOff([]); };
  useUnsaved(changed);
  useEffect(() => { if (!changed && !busy && evalCase && opened && evalCase.updatedAt > opened.updatedAt) show(evalCase); }, [changed, busy, evalCase, opened]);
  const save = () => act(async () => {
    const written = {
      ...(input === was.input ? {} : { input: asMessages ? parseJson(input, "The messages") as unknown as EvalCaseData["input"] : input }),
      ...(context === was.context ? {} : { context: context.trim() ? parseJson(context, "The context") as JsonObject : null }),
    };
    if (!evalCase || !opened) {
      await client.evals.cases.create({ datasetId, input, ...written, expected: readExpected(expected, {}) });
      await onSaved();
      return onDone();
    }
    // Read again just before, so that what others changed since stays.
    const now = await client.evals.cases.get(evalCase.id);
    const saved = await client.evals.cases.update(evalCase.id, {
      ...written, expected: readExpected(expected, opened.expected, now.expected),
      ...(takenOff.length ? { toolResults: withoutEach(now.toolResults, takenOff), approvals: withoutEach(now.approvals, takenOff) } : {}),
    });
    await onSaved();
    show(saved);
  });
  return (
    <PanelForm label="Case" onSubmit={() => void save()} footer={<>
      {evalCase && <Remove what="case" warning="Results of earlier experiments keep their copy of it." onRemove={async () => { await client.evals.cases.delete(evalCase.id); onDone(); await onSaved(); }} />}
      <Button type="submit" size="sm" disabled={busy || !input.trim()}>{evalCase ? "Save" : "Create"}</Button>
    </>}>
      <Field label={asMessages ? "Messages as JSON" : "Question"} mono={asMessages} rows={asMessages ? 10 : 3} value={input} onChange={input => setFields({ ...fields, input })} />
      <Field label="The answer says" help="One text on each line, in any case." value={expected.includes} onChange={set("includes")} />
      <Field label="The answer does not say" value={expected.excludes} onChange={set("excludes")} />
      <Field label="Tools it calls, as JSON" mono help={'As [{ "tool": "find_order", "arguments": { "order": "1042" } }]. Arguments you leave out may be anything.'} value={expected.calls} onChange={set("calls")} />
      <Field label="Tools it does not call" help="One name on each line." value={expected.notCalls} onChange={set("notCalls")} />
      <Field label={asJson ? "Model answer as JSON" : "Model answer"} mono={asJson} help="Only scorers read it, such as a model that judges." value={expected.answer} onChange={set("answer")} />
      <Field label="Context as JSON" mono value={context} onChange={context => setFields({ ...fields, context })} />
      {toolResults.length > 0 && <Saved title="Saved tool results" items={toolResults} nameOf={({ tool }) => tool} onTakeOff={takeOff} />}
      {approvals.length > 0 && <Saved title="Saved approvals" items={approvals} nameOf={({ interruption, tool }) => tool ? `${interruption}, ${tool}` : interruption} onTakeOff={takeOff} />}
      <Problem>{problem}</Problem>
    </PanelForm>
  );
}

/** What an experiment gives instead of running the tool or asking a person. */
function Saved<T extends object>({ title, items, nameOf, onTakeOff }: { title: string; items: readonly T[]; nameOf: (item: T) => string; onTakeOff: (item: T) => void }) {
  return (
    <Section title={title}>
      {items.map((item, index) => (
        <div key={index} className="relative min-w-0">
          <Json title={nameOf(item)} value={item} />
          <Button type="button" variant="ghost" size="xs" className="mt-1" onClick={() => onTakeOff(item)}><XIcon />Take off</Button>
        </div>
      ))}
    </Section>
  );
}
