import type { ComponentProps } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** A button that is only an icon, so its name shows on hover; `hint` says more than the name. */
export function IconAction({ label, hint = label, ...props }: { label: string; hint?: string } & ComponentProps<typeof Button>) {
  return <Tooltip><TooltipTrigger render={<Button variant="ghost" size="icon-xs" aria-label={label} {...props} />} /><TooltipContent>{hint}</TooltipContent></Tooltip>;
}
