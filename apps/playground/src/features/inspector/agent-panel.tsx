import { useEffect, useState } from "react";
import { ChevronsUpDownIcon } from "lucide-react";
import type { AgentInfo, BeavoryClient, ModelInfo } from "@beavory/client";
import { ModelSelector } from "@/components/ai-elements/model-selector";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Code } from "@/features/chat/code";
import { JsonFormFields } from "@/features/chat/json-form-fields";
import { ToolTable } from "@/features/tools/tool-table";
import type { ChatStore } from "@/lib/chat-store";
import { describeForm, type FormValues } from "@/lib/json-form";

const LIMITS = [["maxTurns", "Turns"], ["maxModelAttempts", "Model calls"], ["maxToolCalls", "Tool calls"], ["outputRetries", "Output retries"]] as const;

/** What the next run uses instead of the agent's own; kept per agent while the page is open. */
export interface Settings { context: FormValues; model: ModelInfo | null }

interface Props {
  client: BeavoryClient;
  store: ChatStore;
  agents: readonly AgentInfo[];
  agent: AgentInfo;
  onAgent: (id: string) => void;
  settings: Settings;
  onSettings: (settings: Settings) => void;
}

export function AgentPanel({ client, store, agents, agent, onAgent, settings, onSettings }: Props) {
  const [models, setModels] = useState<readonly ModelInfo[]>([]);
  useEffect(() => {
    setModels([]);
    if (!agent.links.sessions) return;
    let current = true;
    // The choice is optional: without it the agent's own model answers.
    store.models(agent).then(list => { if (current) setModels(list); }, () => { });
    return () => { current = false; };
  }, [store, agent]);
  const form = agent.contextJsonSchema && describeForm(agent.contextJsonSchema);
  const instructions = agent.instructions.sections.filter(section => section.content);
  const modelName = settings.model?.name ?? agent.model.modelId;
  return (
    <div className="flex flex-col gap-5 text-sm">
      <Section title="Agent">
        <DropdownMenu>
          <DropdownMenuTrigger render={<Picker label={"Agent: " + agent.id} value={agent.id} />} />
          <DropdownMenuContent align="start" className="max-h-96">
            <DropdownMenuRadioGroup value={agent.id} onValueChange={onAgent}>
              {agents.map(({ id }) => <DropdownMenuRadioItem key={id} value={id}>{id}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </Section>
      <Section title="Model">
        {models.length > 1
          ? <ModelSelector models={models} selected={settings.model?.id ?? models.find(({ profile }) => profile.modelId === agent.model.modelId)?.id ?? null}
            onSelect={id => onSettings({ ...settings, model: models.find(model => model.id === id)! })} trigger={<Picker label={"Model: " + modelName} value={modelName} />} />
          : <p className="wrap-anywhere">{agent.model.modelId}</p>}
      </Section>
      {form && <Section title="Context"><JsonFormFields form={form} values={settings.context} onChange={context => onSettings({ ...settings, context })} jsonLabel="Context as JSON" /></Section>}
      <Section title="Instructions">
        {instructions.length === 0 && <p className="text-muted-foreground">None</p>}
        {instructions.map(section => <Code key={section.id} title={section.id} value={section.content} />)}
      </Section>
      <Section title="Tools">
        <ToolTable client={client} agent={agent} narrow />
        <p className="text-xs text-muted-foreground">Tools added by plugins are not listed yet.</p>
      </Section>
      <Section title="Limits of a run">
        <dl className="grid grid-cols-[1fr_auto] gap-1">
          {LIMITS.map(([key, label]) => <div key={key} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="tabular-nums">{agent.limits[key]}</dd></div>)}
        </dl>
      </Section>
    </div>
  );
}

function Picker({ label, value, ...props }: { label: string; value: string } & React.ComponentProps<typeof Button>) {
  return <Button variant="outline" size="sm" className="w-full min-w-0 justify-between font-normal" aria-label={label} {...props}><span className="truncate">{value}</span><ChevronsUpDownIcon className="text-muted-foreground" /></Button>;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="flex min-w-0 flex-col gap-2"><h3 className="text-xs font-medium text-muted-foreground">{title}</h3>{children}</section>;
}
