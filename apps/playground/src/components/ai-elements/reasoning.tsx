/* From AI Elements (Copyright 2023 Vercel, Inc., Apache-2.0), https://elements.ai-sdk.dev. Changed: Base UI, no timer, and the text is Markdown of this app. */
import { useState, type ReactNode } from "react"
import { BrainIcon, ChevronDownIcon } from "lucide-react"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"

/** Open while the model thinks, closed once it answers, unless the user decided. */
export function Reasoning({ isStreaming, children }: { isStreaming: boolean; children: ReactNode }) {
  const [chosen, setChosen] = useState<boolean | null>(null)
  return (
    <Collapsible open={chosen ?? isStreaming} onOpenChange={setChosen}>
      <CollapsibleTrigger className="group flex items-center gap-2 rounded-sm text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
        <BrainIcon className="size-3.5" />
        <span className={isStreaming ? "shimmer motion-reduce:shimmer-none" : undefined}>{isStreaming ? "Thinking" : "Reasoning"}</span>
        <ChevronDownIcon className="size-3.5 transition-transform group-data-panel-open:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 border-l pl-3 text-muted-foreground">{children}</CollapsibleContent>
    </Collapsible>
  )
}
