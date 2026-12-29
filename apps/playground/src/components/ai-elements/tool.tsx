/* From AI Elements (Copyright 2023 Vercel, Inc., Apache-2.0), https://elements.ai-sdk.dev. Changed: Base UI, Beavory's tool states, smaller. */
import type { ComponentProps, ReactNode } from "react"
import { ChevronDownIcon, WrenchIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { cn } from "@/lib/utils"

export const Tool = ({ className, ...props }: ComponentProps<typeof Collapsible>) => (
  <Collapsible className={cn("w-full min-w-0 rounded-md border", className)} {...props} />
)

export const ToolHeader = ({ name, status, icon, className, ...props }: ComponentProps<typeof CollapsibleTrigger> & { name: string; status?: string; icon?: ReactNode }) => (
  <CollapsibleTrigger
    className={cn("group flex w-full min-w-0 items-center gap-2 rounded-md px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50", className)}
    {...props}
  >
    <WrenchIcon className="size-3.5 shrink-0 text-muted-foreground" />
    <span className="min-w-0 truncate font-mono text-xs font-medium">{name}</span>
    {status && <Badge variant="secondary" className="gap-1 font-normal [&>svg]:size-3!">{icon}{status}</Badge>}
    <ChevronDownIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-180" />
  </CollapsibleTrigger>
)

export const ToolContent = ({ className, ...props }: ComponentProps<typeof CollapsibleContent>) => (
  <CollapsibleContent className={cn("flex min-w-0 flex-col gap-2 border-t p-3 text-sm", className)} {...props} />
)
