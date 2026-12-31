import { useEffect, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import type { AgentInfo, ModelInfo } from "@beavory/client";
import { ModelSelector } from "@/components/ai-elements/model-selector";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { Settings } from "@/features/inspector/agent-panel";
import { useMedia } from "@/hooks/use-media";
import type { ChatStore } from "@/lib/chat-store";

/** Room for the efforts beside the list of models. */
const EFFORTS_BESIDE = "(min-width: 640px)";
/** Time for a slow hand to cross from the row to the efforts. */
const EFFORTS_CLOSE_MS = 600;
const DEFAULT_EFFORT = "default";

interface Props {
  store: ChatStore;
  agent: AgentInfo;
  settings: Settings;
  onSettings: (settings: Partial<Settings>) => void;
  /** Runs an action and shows its error in the composer. */
  attempt: (action: () => Promise<void>) => Promise<void>;
}

/** The model and reasoning effort of the next run. An agent without Sessions always uses its own. */
export function ModelPicker({ store, agent, settings, onSettings, attempt }: Props) {
  const [models, setModels] = useState<readonly ModelInfo[]>([]), [busy, setBusy] = useState(false);
  const beside = useMedia(EFFORTS_BESIDE);
  const stored = agent.links.sessions !== undefined;
  useEffect(() => {
    if (!stored) return;
    let current = true;
    // The choice is optional: without it the agent's own model answers.
    store.models(agent).then(list => { if (current) setModels(list); }, () => { });
    return () => { current = false; };
  }, [store, agent, stored]);
  const selected = settings.model?.id ?? `${agent.model.providerId}/${agent.model.modelId}`;
  const name = settings.model?.name ?? models.find(({ id }) => id === selected)?.name ?? agent.model.modelId, effort = settings.effort?.level ?? DEFAULT_EFFORT;
  const setEffort = (level: string) => attempt(async () => {
    if (level === DEFAULT_EFFORT) return onSettings({ effort: null });
    setBusy(true);
    try { onSettings({ effort: { level, options: await store.effortOptions(agent, settings.model?.profile ?? null, level) } }); } finally { setBusy(false); }
  });
  if (!stored) return <span className="truncate px-2 text-xs text-muted-foreground">{name}</span>;
  const efforts = models.find(({ id }) => id === selected)?.profile.efforts?.filter(level => level !== DEFAULT_EFFORT) ?? [], reasons = efforts.length > 0;
  return (
    // An effort is in the options of one provider, so another model starts without it.
    <ModelSelector models={models} selected={selected} onSelect={id => { if (id !== selected) onSettings({ model: models.find(model => model.id === id)!, effort: null }); }}
      trigger={
        <Button type="button" variant="ghost" size="sm" className="min-w-0 max-w-72 rounded-full font-normal text-foreground" aria-label={`Model: ${name}${reasons ? `, effort: ${effort}` : ""}`} disabled={busy}>
          <span className="truncate">{name}</span>{reasons && <span className="text-muted-foreground capitalize">{effort}</span>}<ChevronDownIcon className="text-muted-foreground" />
        </Button>
      }
      more={close => reasons && (
        <div className="border-t p-2">
          <DropdownMenu>
            <DropdownMenuTrigger openOnHover delay={0} closeDelay={EFFORTS_CLOSE_MS} render={<Button type="button" variant="ghost" size="sm" className="w-full px-2 text-sm font-normal" aria-label={"Effort: " + effort} />}>
              Effort<span className="ml-auto text-muted-foreground capitalize">{effort}</span><ChevronRightIcon className="text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent side={beside ? "right" : "top"} align="end" sideOffset={beside ? 12 : 4} className="w-40 rounded-2xl">
              <DropdownMenuRadioGroup value={effort} onValueChange={level => { close(); void setEffort(level as string); }}>
                {[DEFAULT_EFFORT, ...efforts].map(level => <DropdownMenuRadioItem closeOnClick key={level} value={level} className="capitalize">{level}</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )} />
  );
}
