/* From AI Elements (Copyright 2023 Vercel, Inc., Apache-2.0), https://elements.ai-sdk.dev. Changed: the caller shows it only while an answer is needed, so it has no states. */
import type { ComponentProps } from "react"
import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export const Confirmation = ({ className, ...props }: ComponentProps<typeof Alert>) => (
  <Alert className={cn("flex flex-col gap-3 rounded-md p-3", className)} {...props} />
)
export const ConfirmationTitle = ({ className, ...props }: ComponentProps<"h2">) => <h2 className={cn("font-medium", className)} {...props} />
export const ConfirmationActions = ({ className, ...props }: ComponentProps<"div">) => (
  <div className={cn("flex items-center justify-end gap-2", className)} {...props} />
)
export const ConfirmationAction = (props: ComponentProps<typeof Button>) => <Button size="sm" type="button" {...props} />
