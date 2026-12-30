import { useState } from "react";
import type { BeavoryClient, EvalCaseData, JsonObject } from "@beavory/client";
import { XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Json } from "@/features/chat/code";
import { Empty, Field, PanelForm, Problem, Remove, Section, useAction } from "@/features/datasets/parts";
import { caseText, expectedForm, parseJson, readExpected } from "@/lib/datasets";
import { time } from "@/lib/format";

/** How many checks a case has, by what they look at. */
function checksText({ includes = [], excludes = [], calls = [], notCalls = [], answer }: EvalCaseData["expected"]): string {
  const texts = includes.length + excludes.length, tools = calls.length + notCalls.length;
  return [texts && `${texts} on the text`, tools && `${tools} on tools`, answer !== undefined && "model answer"].filter(Boolean).join(", ") || "–";
}

export function CasesTable({ cases, picked, onPick }: { cases: readonly EvalCaseData[]; picked: string | null; onPick: (id: string) => void }) {
  if (!cases.length) return <Empty>No cases yet. Write one with New case, or open a run in Traces and choose Add to dataset.</Empty>;
  return (
    <div className="min-w-0 rounded-lg border">
      <Table>
        <TableHeader className="bg-muted/50"><TableRow><TableHead>Question</TableHead><TableHead>Checks</TableHead><TableHead className="text-right">Saved answers</TableHead><TableHead>Changed</TableHead></TableRow></TableHeader>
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

/** A new case, or one that is changed. */
export function CaseForm({ client, datasetId, evalCase, onSaved, onDone }: { client: BeavoryClient; datasetId: string; evalCase?: EvalCaseData; onSaved: () => Promise<void>; onDone: () => void }) {
  const before = evalCase?.expected ?? {}, asMessages = evalCase !== undefined && typeof evalCase.input !== "string", inputText = !evalCase ? "" : typeof evalCase.input === "string" ? evalCase.input : JSON.stringify(evalCase.input, null, 2);
  const [input, setInput] = useState(inputText), [form, setForm] = useState(expectedForm(before)), [context, setContext] = useState(evalCase?.context ? JSON.stringify(evalCase.context, null, 2) : "");
  /** What was taken off, as text: an experiment may add saved answers to the case while this form is open, and those must stay. */
  const [dropped, setDropped] = useState<readonly string[]>([]), kept = <T,>(items: readonly T[] = []) => items.filter(item => !dropped.includes(JSON.stringify(item)));
  const toolResults = kept(evalCase?.toolResults), approvals = kept(evalCase?.approvals), drop = (item: object) => setDropped([...dropped, JSON.stringify(item)]);
  const { busy, problem, act } = useAction(), set = (key: keyof typeof form) => (value: string) => setForm({ ...form, [key]: value });
  const save = () => act(async () => {
    const values = {
      input: asMessages ? parseJson(input, "The messages") as unknown as EvalCaseData["input"] : input, expected: readExpected(form, before),
      context: context.trim() ? parseJson(context, "The context") as JsonObject : null,
    };
    if (evalCase) {
      // Read again just before: only what was taken off changes.
      const now = dropped.length ? await client.evals.cases.get(evalCase.id) : null;
      await client.evals.cases.update(evalCase.id, { ...values, ...(now ? { toolResults: kept(now.toolResults), approvals: kept(now.approvals) } : {}) });
    } else await client.evals.cases.create({ datasetId, ...values });
    await onSaved();
    setDropped([]);
    if (!evalCase) onDone();
  });
  return (
    <PanelForm label="Case" onSubmit={() => void save()} footer={<>
      {evalCase && <Remove what="case" warning="Results of earlier experiments keep their copy of it." onRemove={async () => { await client.evals.cases.delete(evalCase.id); onDone(); await onSaved(); }} />}
      <Button type="submit" size="sm" disabled={busy || !input.trim()}>{evalCase ? "Save" : "Create"}</Button>
    </>}>
      <Field label={asMessages ? "Messages as JSON" : "Question"} mono={asMessages} rows={asMessages ? 10 : 3} value={input} onChange={setInput} />
      <Field label="The answer says" help="One text on each line, in any case." value={form.includes} onChange={set("includes")} />
      <Field label="The answer does not say" value={form.excludes} onChange={set("excludes")} />
      <Field label="Tools it calls, as JSON" mono help={'As [{ "tool": "find_order", "arguments": { "order": "1042" } }]. Arguments you leave out may be anything.'} value={form.calls} onChange={set("calls")} />
      <Field label="Tools it does not call" help="One name on each line." value={form.notCalls} onChange={set("notCalls")} />
      <Field label="Model answer" help="Only scorers read it, such as a model that judges." value={form.answer} onChange={set("answer")} />
      <Field label="Context as JSON" mono value={context} onChange={setContext} />
      {toolResults.length > 0 && <Saved title="Saved tool results" items={toolResults} nameOf={({ tool }) => tool} onDrop={drop} />}
      {approvals.length > 0 && <Saved title="Saved approvals" items={approvals} nameOf={({ interruption, tool }) => tool ? `${interruption}, ${tool}` : interruption} onDrop={drop} />}
      <Problem>{problem}</Problem>
    </PanelForm>
  );
}

/** What an experiment gives instead of running the tool or asking a person. */
function Saved<T extends object>({ title, items, nameOf, onDrop }: { title: string; items: readonly T[]; nameOf: (item: T) => string; onDrop: (item: T) => void }) {
  return (
    <Section title={title}>
      {items.map((item, index) => (
        <div key={index} className="relative min-w-0">
          <Json title={nameOf(item)} value={item} />
          <Button type="button" variant="ghost" size="xs" className="mt-1" onClick={() => onDrop(item)}><XIcon />Take off</Button>
        </div>
      ))}
    </Section>
  );
}
