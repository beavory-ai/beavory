/* From AI Elements (Copyright 2023 Vercel, Inc., Apache-2.0), https://elements.ai-sdk.dev. Changed: Base UI, one component for the whole list, no logos from models.dev. */
import { useState, type ReactElement } from "react"
import { CheckIcon } from "lucide-react"
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog"

interface Props { models: readonly { id: string; name: string }[]; selected: string | null; onSelect: (id: string) => void; trigger: ReactElement }

export function ModelSelector({ models, selected, onSelect, trigger }: Props) {
  const [open, setOpen] = useState(false)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={trigger} />
      <DialogContent showCloseButton={false} className="overflow-hidden p-0">
        <DialogTitle className="sr-only">Choose a model</DialogTitle>
        <DialogDescription className="sr-only">Search and pick the model that answers</DialogDescription>
        <Command>
          <CommandInput placeholder="Search models" />
          <CommandList>
            <CommandEmpty>No model with this name</CommandEmpty>
            {models.map(({ id, name }) => (
              <CommandItem key={id} value={id} keywords={[name]} onSelect={() => { onSelect(id); setOpen(false) }}>
                <span className="min-w-0 flex-1 truncate">{name}</span>
                {id === selected && <CheckIcon aria-label="Selected" />}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  )
}
