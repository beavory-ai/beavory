/* From AI Elements (Copyright 2023 Vercel, Inc., Apache-2.0), https://elements.ai-sdk.dev. Changed: Base UI, one component for the whole list, beside its button and not in a dialog, no logos from models.dev. */
import { useState, type ReactElement, type ReactNode } from "react"
import { CheckIcon } from "lucide-react"
import type { ModelInfo } from "@beavory/client"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"

interface Props {
  models: readonly ModelInfo[]
  selected: string | null
  onSelect: (id: string) => void
  trigger: ReactElement
  /** More to choose for the model, below the list; the list then stays open after a click on a model. */
  more?: (close: () => void) => ReactNode
}

export function ModelSelector({ models, selected, onSelect, trigger, more }: Props) {
  const [open, setOpen] = useState(false), close = () => setOpen(false)
  const providers = new Map(models.map(({ profile: { providerId, providerName } }) => [providerId, providerName ?? providerId]))
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={trigger} />
      <PopoverContent align="end" aria-label="Choose a model" className="w-72 gap-0 rounded-2xl p-0">
        <Command className="h-auto rounded-2xl! bg-transparent" {...(selected ? { defaultValue: selected } : {})}>
          <CommandInput placeholder="Search models" />
          <CommandList>
            <CommandEmpty>No models found</CommandEmpty>
            {[...providers].map(([provider, heading]) => (
              <CommandGroup key={provider} heading={heading}>
                {models.filter(({ profile }) => profile.providerId === provider).map(({ id, name, profile: { modelId } }) => (
                  <CommandItem key={id} value={id} keywords={[name]} onSelect={() => { onSelect(id); if (!more) close() }}>
                    <span className="min-w-0 flex-1 truncate">{name}{name !== modelId && <span className="block truncate text-xs text-muted-foreground">{modelId}</span>}</span>
                    {id === selected && <CheckIcon role="img" aria-label="Selected" />}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
        {more?.(close)}
      </PopoverContent>
    </Popover>
  )
}
