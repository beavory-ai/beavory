/* From AI Elements (Copyright 2023 Vercel, Inc., Apache-2.0), https://elements.ai-sdk.dev. Changed: Base UI, no timer, starts closed, and holds the tools too. */
import type { ReactNode } from "react"
import { ChevronDownIcon } from "lucide-react"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"

export function Reasoning({ title, isStreaming, children }: { title: string; isStreaming: boolean; children: ReactNode }) {
  return (
    <Collapsible className="min-w-0">
      <CollapsibleTrigger className="group flex max-w-full items-center gap-1.5 rounded-sm text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
        <span className={isStreaming ? "min-w-0 truncate shimmer motion-reduce:shimmer-none" : "min-w-0 truncate"}>{title}</span>
        <ChevronDownIcon className="size-3.5 shrink-0 transition-transform group-data-panel-open:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 ml-1 flex min-w-0 flex-col gap-2 border-l pl-4 text-muted-foreground">{children}</CollapsibleContent>
    </Collapsible>
  )
}
