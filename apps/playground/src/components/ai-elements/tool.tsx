/* From AI Elements (Copyright 2023 Vercel, Inc., Apache-2.0), https://elements.ai-sdk.dev. Changed: Base UI, Beavory's tool states, one plain line instead of a card. */
import type { ComponentProps, ReactNode } from "react"
import { ChevronDownIcon } from "lucide-react"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { cn } from "@/lib/utils"

export const Tool = ({ className, ...props }: ComponentProps<typeof Collapsible>) => (
  <Collapsible className={cn("w-full min-w-0", className)} {...props} />
)

export const ToolHeader = ({ name, kind, status, icon, className, ...props }: ComponentProps<typeof CollapsibleTrigger> & { name: string; kind: ReactNode; status: string; icon: ReactNode }) => (
  <CollapsibleTrigger
    className={cn("group flex max-w-full min-w-0 items-center gap-2 rounded-sm text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 [&_svg]:size-3.5 [&_svg]:shrink-0", className)}
    {...props}
  >
    {kind}
    <span className="min-w-0 truncate font-mono font-medium text-foreground">{name}</span>
    <span className="flex shrink-0 items-center gap-1">{icon}{status}</span>
    <ChevronDownIcon className="transition-transform group-data-panel-open:rotate-180" />
  </CollapsibleTrigger>
)

export const ToolContent = ({ className, ...props }: ComponentProps<typeof CollapsibleContent>) => (
  <CollapsibleContent className={cn("mt-2 flex min-w-0 flex-col gap-2 pl-5.5 text-sm text-foreground", className)} {...props} />
)
