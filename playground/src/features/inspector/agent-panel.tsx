import { useState } from "react";
import { ChevronsUpDownIcon } from "lucide-react";
import type { AgentInfo, BeavoryClient, JsonObject, ModelInfo } from "@beavory/client";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { PlainText } from "@/features/chat/code";
import { JsonFormFields } from "@/features/chat/json-form-fields";
import { PluginBadges } from "@/features/plugins/plugins-page";
import { ToolBadges } from "@/features/tools/tool-table";
import { describeForm, type FormValues } from "@/lib/json-form";

const LIMITS = [["maxTurns", "Turns"], ["maxModelAttempts", "Model calls"], ["maxToolCalls", "Tool calls"], ["outputRetries", "Output retries"]] as const;

/** What the next run uses instead of the agent's own; kept per agent while the page is open. */
export interface Settings { context: FormValues; model: ModelInfo | null; effort: { level: string; options: JsonObject } | null; disabledTools: readonly string[] }

interface Props {
  client: BeavoryClient;
  agents: readonly AgentInfo[];
  agent: AgentInfo;
  onAgent: (id: string) => void;
  settings: Settings;
  onSettings: (settings: Partial<Settings>) => void;
}

export function AgentPanel({ client, agents, agent, onAgent, settings, onSettings }: Props) {
  const form = agent.contextJsonSchema && describeForm(agent.contextJsonSchema);
  /** A plugin brings and takes its tools. */
  const [changes, setChanges] = useState(0);
  const instructions = agent.instructions.sections.filter(section => section.content);
  return (
    <div className="flex flex-col gap-5 text-sm">
      <DropdownMenu>
        <DropdownMenuTrigger render={<Picker label={"Agent: " + agent.id} value={agent.id} />} />
        <DropdownMenuContent align="start" className="max-h-96">
          <DropdownMenuRadioGroup value={agent.id} onValueChange={onAgent}>
            {agents.map(({ id }) => <DropdownMenuRadioItem closeOnClick key={id} value={id}>{id}</DropdownMenuRadioItem>)}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {form && <Section title="Context"><JsonFormFields form={form} values={settings.context} onChange={context => onSettings({ context })} jsonLabel="Context as JSON" /></Section>}
      <Section title="Instructions">
        {instructions.length === 0 && <p className="text-muted-foreground">None</p>}
        {instructions.map(section => <PlainText key={section.id} title={section.id} value={section.content} />)}
      </Section>
      <Section title="Tools">
        <ToolBadges client={client} agent={agent} changes={changes} disabled={settings.disabledTools} onDisabled={disabledTools => onSettings({ disabledTools })} />
      </Section>
      <Section title="Plugins"><PluginBadges client={client} agent={agent} onChanged={() => setChanges(now => now + 1)} /></Section>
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
