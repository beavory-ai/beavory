/* From AI Elements (Copyright 2023 Vercel, Inc., Apache-2.0), https://elements.ai-sdk.dev. Changed: only its layout; the text, files and sending belong to the composer. */
import type { ComponentProps } from "react"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group"
import { cn } from "@/lib/utils"

export const PromptInput = ({ className, ...props }: ComponentProps<typeof InputGroup>) => (
  <InputGroup
    className={cn("h-auto overflow-hidden rounded-3xl border-transparent bg-muted dark:bg-muted has-[[data-slot=input-group-control]:focus-visible]:border-ring! has-[[data-slot=input-group-control]:focus-visible]:ring-0!", className)}
    {...props}
  />
)
export const PromptInputTextarea = ({ className, ...props }: ComponentProps<typeof InputGroupTextarea>) => (
  <InputGroupTextarea className={cn("field-sizing-content max-h-48 min-h-14 px-4 pt-3.5", className)} {...props} />
)
export const PromptInputHeader = (props: Omit<ComponentProps<typeof InputGroupAddon>, "align">) => <InputGroupAddon align="block-start" {...props} />
export const PromptInputFooter = ({ className, ...props }: Omit<ComponentProps<typeof InputGroupAddon>, "align">) => (
  <InputGroupAddon align="block-end" className={cn("justify-between gap-1 px-3 pb-3", className)} {...props} />
)
export const PromptInputTools = ({ className, ...props }: ComponentProps<"div">) => <div className={cn("flex min-w-0 items-center gap-1", className)} {...props} />
export const PromptInputButton = (props: ComponentProps<typeof InputGroupButton>) => <InputGroupButton size="icon-sm" className="rounded-full" {...props} />
