import { useCallback, useEffect, useState } from "react";
import type { AgentInfo, BeavoryClient, ModelInfo } from "@beavory/client";
import { ChevronDownIcon, PlayIcon } from "lucide-react";
import { ModelSelector } from "@/components/ai-elements/model-selector";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Field, Note, PanelForm, Problem, useAction, useUnsaved } from "@/features/evals/parts";
import { usePolled } from "@/hooks/use-polled";
import type { ChatStore } from "@/lib/chat-store";
import { promptOf, startOptions } from "@/lib/datasets";
import { readAll } from "@/lib/read-all";

const CASES_EVERY_MS = 60_000;

/** What to ask all the cases with. Without a change it is the agent as it is in the code. */
export function RunForm({ client, store, agent, datasetId, onStart }: { client: BeavoryClient; store: ChatStore; agent: AgentInfo | undefined; datasetId: string; onStart: (experimentId: string) => void }) {
  const ownPrompt = agent ? promptOf(agent.instructions) : "";
  const [prompt, setPrompt] = useState(ownPrompt), [model, setModel] = useState<ModelInfo | null>(null), [repeat, setRepeat] = useState("1"), [models, setModels] = useState<readonly ModelInfo[]>([]);
  const { value: cases, problem: casesProblem } = usePolled(useCallback(async () => (await readAll(options => client.evals.cases.list({ datasetId, ...options }))).length, [client, datasetId]), CASES_EVERY_MS);
  const { busy, problem, act } = useAction(), stored = agent?.links.sessions !== undefined;
  useUnsaved(prompt !== ownPrompt);
  useEffect(() => {
    if (!agent || !stored) return;
    let current = true;
    // The choice is optional: without it the agent's own model answers.
    store.models(agent).then(list => { if (current) setModels(list); }, () => { });
    return () => { current = false; };
  }, [store, agent, stored]);
  if (!agent) return <div className="p-4"><Note>This server no longer has the agent of this dataset.</Note></div>;
  const own = `${agent.model.providerId}/${agent.model.modelId}`, ownName = models.find(({ id }) => id === own)?.name ?? agent.model.modelId, total = (cases ?? 0) * (Number(repeat) || 0);
  return (
    <PanelForm label="Run experiment" onSubmit={() => void act(async () => { const { id } = await client.evals.experiments.start({ datasetId, ...startOptions({ prompt, model, repeat }, agent.instructions) }); onStart(id); })}
      footer={<><p className="mr-auto text-xs text-muted-foreground">{total ? `Asks the model for ${total} ${total === 1 ? "answer" : "answers"}.` : ""} Tools do not run, except those the server's code lists in <code>realTools</code>.</p><Button type="submit" size="sm" disabled={busy || cases === 0}><PlayIcon />Run</Button></>}>
      {cases === 0 && <Note>This dataset has no cases yet.</Note>}
      <div className="flex flex-col gap-1.5">
        <span className="text-sm font-medium">Model</span>
        {models.length > 1 ? <ModelSelector models={models} selected={model?.id ?? own} onSelect={id => setModel(id === own ? null : models.find(one => one.id === id)!)}
          trigger={<Button type="button" variant="outline" size="sm" aria-label={"Model: " + (model?.name ?? ownName)} className="justify-between font-normal"><span className="truncate">{model?.name ?? ownName}</span><ChevronDownIcon className="text-muted-foreground" /></Button>} /> : <span className="text-muted-foreground">{ownName}</span>}
      </div>
      <Field label="Prompt" rows={10} help="The agent's instructions. A change here is only for this experiment; the agent keeps its own." value={prompt} onChange={setPrompt} />
      <div className="flex flex-col gap-1.5"><Label htmlFor="repeat">Repetitions</Label><Input id="repeat" inputMode="numeric" className="w-24" value={repeat} onChange={event => setRepeat(event.target.value)} /><p className="text-xs text-muted-foreground">How often each case is asked. More of them show how much the answers vary.</p></div>
      <Problem>{problem || casesProblem}</Problem>
    </PanelForm>
  );
}
