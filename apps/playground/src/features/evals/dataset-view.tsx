import { useCallback, useState } from "react";
import type { BeavoryClient, EvalDatasetData } from "@beavory/client";
import { ChevronLeftIcon, FlaskConicalIcon, PlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CaseForm, CasesTable } from "@/features/evals/cases";
import { ScorerList } from "@/features/evals/datasets-page";
import { Empty, Field, PanelForm, Problem, Remove, Unsaved, useAction, useLeave, useUnsaved, type Scorers } from "@/features/evals/parts";
import { Split } from "@/features/system/split";
import { usePolled } from "@/hooks/use-polled";
import { readAll } from "@/lib/read-all";
import type { Route } from "@/lib/route";

const PANEL_WIDTH = "w-[28rem] xl:w-[34rem]";
/** People change cases, not the page: they are read again after a change, and now and then for the changes of others. */
const CASES_EVERY_MS = 60_000;
const NEW_CASE = "new case", SETTINGS = "settings", CASE = "case";
const TITLES = { [NEW_CASE]: "New case", [SETTINGS]: "Dataset", [CASE]: "Case" } as const;

/** The cases of one dataset. */
export function DatasetView({ client, datasetId, scorers, locked, show }: { client: BeavoryClient; datasetId: string; scorers: Scorers; locked: boolean; show: (route: Route) => void }) {
  const { unsaved, leave, asking } = useLeave(), [panel, setPanel] = useState<{ kind: typeof NEW_CASE | typeof SETTINGS } | { kind: typeof CASE; id: string } | null>(null);
  const { value: dataset, problem, refresh } = usePolled(useCallback(() => client.evals.datasets.get(datasetId), [client, datasetId]), CASES_EVERY_MS);
  const { value: cases, problem: casesProblem, refresh: refreshCases } = usePolled(useCallback(() => readAll(options => client.evals.cases.list({ datasetId, ...options })), [client, datasetId]), CASES_EVERY_MS);
  const all = () => show({ page: "datasets", datasetId: null }), close = () => setPanel(null);
  const toggle = (kind: typeof NEW_CASE | typeof SETTINGS) => leave(() => setPanel(panel?.kind === kind ? null : { kind }));
  const picked = panel?.kind === CASE ? cases?.find(({ id }) => id === panel.id) : undefined;
  if (!dataset) return problem ? <div className="flex flex-col items-start gap-3 p-4"><Problem>{problem}</Problem><Button size="sm" variant="outline" onClick={all}>All datasets</Button></div> : null;
  const details = !panel ? null
    : panel.kind === SETTINGS ? <DatasetForm client={client} dataset={dataset} scorers={scorers} onSaved={refresh} onDeleted={all} />
      : panel.kind === NEW_CASE ? <CaseForm key={NEW_CASE} client={client} datasetId={datasetId} onSaved={refreshCases} onDone={close} />
        : picked ? <CaseForm key={picked.id} client={client} datasetId={datasetId} evalCase={picked} onSaved={refreshCases} onDone={close} />
          : <div className="p-4"><Empty>This case was deleted.</Empty></div>;
  return (
    <Unsaved value={unsaved}><div className="flex min-h-0 flex-1 flex-col">
      {asking}
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-sm">
        <Button variant="ghost" size="sm" onClick={() => leave(all)}><ChevronLeftIcon />All datasets</Button>
        <span className="min-w-0 truncate font-medium">{datasetId}</span><span className="truncate text-muted-foreground">{dataset.agentId}{cases && `, ${cases.length} ${cases.length === 1 ? "case" : "cases"}`}</span>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="ghost" size="sm" aria-pressed={panel?.kind === SETTINGS} onClick={() => toggle(SETTINGS)}>Dataset settings</Button>
          <Button variant="outline" size="sm" onClick={() => leave(() => show({ page: "experiments", datasetId, experimentId: null, baselineId: null }))}><FlaskConicalIcon />Show experiments</Button>
          <Button size="sm" aria-pressed={panel?.kind === NEW_CASE} onClick={() => toggle(NEW_CASE)}><PlusIcon />New case</Button>
        </div>
      </div>
      {(problem || casesProblem) && <div className="border-b px-4 py-2"><Problem>{problem || casesProblem}</Problem></div>}
      <Split title={panel ? TITLES[panel.kind] : ""} width={PANEL_WIDTH} locked={locked} onClose={() => leave(close)} details={details}>
        {cases && <CasesTable cases={cases} picked={panel?.kind === CASE ? panel.id : null} onPick={id => leave(() => setPanel(id === picked?.id ? null : { kind: CASE, id }))} />}
      </Split>
    </div></Unsaved>
  );
}

function DatasetForm({ client, dataset, scorers, onSaved, onDeleted }: { client: BeavoryClient; dataset: EvalDatasetData; scorers: Scorers; onSaved: () => Promise<void>; onDeleted: () => void }) {
  const [description, setDescription] = useState(dataset.description ?? ""), [chosen, setChosen] = useState<readonly string[]>(dataset.scorers), { busy, problem, act } = useAction();
  useUnsaved(description !== (dataset.description ?? "") || JSON.stringify([...chosen].sort()) !== JSON.stringify([...dataset.scorers].sort()));
  return (
    <PanelForm label="Dataset" footer={<><Remove what="dataset" warning="Its cases go with it. One with experiments stays until those are deleted." onRemove={async () => { await client.evals.datasets.delete(dataset.id); onDeleted(); }} /><Button type="submit" size="sm" disabled={busy}>Save</Button></>}
      onSubmit={() => void act(async () => { await client.evals.datasets.update(dataset.id, { description: description.trim() || null, scorers: [...chosen] }); await onSaved(); })}>
      <Field label="Description" value={description} onChange={setDescription} />
      <ScorerList scorers={scorers} chosen={chosen} onChange={setChosen} />
      <Problem>{problem}</Problem>
    </PanelForm>
  );
}
