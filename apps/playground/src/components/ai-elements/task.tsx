/* From AI Elements (Copyright 2023 Vercel, Inc., Apache-2.0), https://elements.ai-sdk.dev. Changed: Base UI, a slot at the end of the title, smaller. */
import type { ComponentProps, ReactNode } from "react"
import { ChevronDownIcon } from "lucide-react"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { cn } from "@/lib/utils"

export const Task = ({ defaultOpen = true, ...props }: ComponentProps<typeof Collapsible>) => <Collapsible defaultOpen={defaultOpen} {...props} />

export const TaskTrigger = ({ title, className, children, ...props }: ComponentProps<typeof CollapsibleTrigger> & { title: string; children?: ReactNode }) => (
  <CollapsibleTrigger
    className={cn("group flex w-full min-w-0 items-center gap-1.5 rounded-sm py-1 text-left text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50", className)}
    {...props}
  >
    <ChevronDownIcon className="size-3.5 shrink-0 -rotate-90 text-muted-foreground transition-transform group-data-panel-open:rotate-0" />
    <span className="min-w-0 flex-1 truncate">{title}</span>
    {children}
  </CollapsibleTrigger>
)

export const TaskContent = ({ children, className, ...props }: ComponentProps<typeof CollapsibleContent>) => (
  <CollapsibleContent className={cn("min-w-0", className)} {...props}>
    <div className="ml-1.5 flex min-w-0 flex-col border-l pl-2">{children}</div>
  </CollapsibleContent>
)
