import { PanelLeftIcon, PanelRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface Props {
  title: string;
  /** What its head says while it is open, instead of its name. */
  heading?: string;
  open: boolean; onOpen: (open: boolean) => void;
  /** Of the lane while it is open; folded it is a narrow strip. */
  className?: string;
  /** Stays in the strip. */
  action?: React.ReactNode;
  side?: "left" | "right"; hidden?: boolean;
  /** Without its head, where it is the only one. */
  bare?: boolean;
  children: React.ReactNode;
}

/** A column of a page that folds to a strip with its name. What is in it stays, such as a text being written. */
export function Lane({ title, heading = title, open, onOpen, className, action, side = "left", hidden, bare = false, children }: Props) {
  const Icon = side === "left" ? PanelLeftIcon : PanelRightIcon;
  return (
    <section aria-label={title} hidden={hidden} className={cn("flex min-h-0 min-w-0 flex-col", open ? className : "w-11 shrink-0 bg-sidebar")}>
      {!bare && (
        <div className={open ? "flex h-11 shrink-0 items-center gap-1.5 border-b px-2" : "flex min-h-0 flex-1 flex-col items-center gap-2 py-2"}>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground aria-expanded:hover:bg-muted" aria-label={title} title={open ? `Fold ${title}` : `Open ${title}`} aria-expanded={open} onClick={() => onOpen(!open)}><Icon /></Button>
          {open ? <h3 className="min-w-0 flex-1 truncate text-sm font-medium">{heading}</h3> : <span aria-hidden className="order-last flex-1 cursor-pointer text-sm font-medium text-muted-foreground [writing-mode:vertical-rl] hover:text-foreground" onClick={() => onOpen(true)}>{title}</span>}
          {action}
        </div>
      )}
      <div hidden={!open} className="flex min-h-0 flex-1 flex-col">{children}</div>
    </section>
  );
}
