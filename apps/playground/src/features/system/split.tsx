import { XIcon } from "lucide-react";
import { Side } from "@/components/side";
import { Button } from "@/components/ui/button";
import { useMedia } from "@/hooks/use-media";

export const DETAILS_BESIDE = "(min-width: 64rem)";

/**
 * A list, or a drawing, with what the user picked from it in the right column, or above it where there is no room.
 * The column is wide enough for the steps of a run and one of them beside each other, unless `width` says otherwise.
 * `from` is the width of the page that has room for it.
 */
export function Split({ title, details, locked, onClose, width = "w-[58%]", from = DETAILS_BESIDE, className = "gap-4 overflow-y-auto p-4", children }: { title: string; width?: string; from?: string; className?: string; details: React.ReactNode; locked: boolean; onClose: () => void; children: React.ReactNode }) {
  const beside = useMedia(from), open = Boolean(details);
  return (
    <div className="flex min-h-0 flex-1">
      <div className={"flex min-w-0 flex-1 flex-col text-sm " + className}>{children}</div>
      {beside && open && (
        <aside aria-label={title} className={"flex shrink-0 flex-col border-l " + width}>
          <div className="flex h-11 shrink-0 items-center justify-between border-b px-3 text-sm font-medium"><span className="min-w-0 truncate">{title}</span><Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}><XIcon /></Button></div>
          <div className="min-h-0 flex-1">{details}</div>
        </aside>
      )}
      {!beside && <Side side="right" title={title} open={open && !locked} onOpen={next => { if (!next) onClose(); }}><div className="h-full pt-10">{details}</div></Side>}
    </div>
  );
}
