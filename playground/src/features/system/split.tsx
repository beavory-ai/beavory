import { XIcon } from "lucide-react";
import { Column, Columns, Divider } from "@/components/columns";
import { Side } from "@/components/side";
import { Button } from "@/components/ui/button";
import { useMedia } from "@/hooks/use-media";

export const DETAILS_BESIDE = "(min-width: 64rem)";
const MIN_LIST = 320, MIN_DETAILS = 320;

/**
 * A list with what the user picked from it in the right column, or above it where there is no room.
 * The column starts wide enough for the steps of a run and one of them beside each other, unless `size` says otherwise.
 */
export function Split({ id, title, details, locked, onClose, size = "58%", className = "gap-4 overflow-y-auto p-4", children }: { id: string; title: string; size?: number | string; className?: string; details: React.ReactNode; locked: boolean; onClose: () => void; children: React.ReactNode }) {
  const beside = useMedia(DETAILS_BESIDE), open = Boolean(details), column = beside && open;
  return (
    <div className="flex min-h-0 flex-1">
      <Columns id={id} shown={column ? ["list", "details"] : ["list"]}>
        <Column id="list" min={MIN_LIST}><div className={"flex min-h-0 min-w-0 flex-1 flex-col text-sm " + className}>{children}</div></Column>
        {column && <Divider label={`Width of ${title}`} />}
        {column && (
          <Column id="details" size={size} min={MIN_DETAILS}>
            <aside aria-label={title} className="flex min-h-0 flex-1 flex-col">
              <div className="flex h-11 shrink-0 items-center justify-between border-b px-3 text-sm font-medium"><span className="min-w-0 truncate">{title}</span><Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}><XIcon /></Button></div>
              <div className="min-h-0 flex-1">{details}</div>
            </aside>
          </Column>
        )}
      </Columns>
      {!beside && <Side side="right" title={title} open={open && !locked} onOpen={next => { if (!next) onClose(); }}><div className="h-full pt-10">{details}</div></Side>}
    </div>
  );
}
