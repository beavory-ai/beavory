import { XIcon } from "lucide-react";
import { Side } from "@/components/side";
import { Button } from "@/components/ui/button";
import { useMedia } from "@/hooks/use-media";

const DETAILS_BESIDE = "(min-width: 64rem)";

/** Room for the steps and one of them beside each other. */
const WIDTH = "w-[58%]";

/** A list with what the user picked from it in the right column, or above it where there is no room. */
export function Split({ title, details, locked, onClose, children }: { title: string; details: React.ReactNode; locked: boolean; onClose: () => void; children: React.ReactNode }) {
  const beside = useMedia(DETAILS_BESIDE), open = details !== null;
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-sm">{children}</div>
      {beside && open && (
        <aside aria-label={title} className={"flex shrink-0 flex-col border-l " + WIDTH}>
          <div className="flex h-11 shrink-0 items-center justify-between border-b px-3 text-sm font-medium">{title}<Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}><XIcon /></Button></div>
          <div className="min-h-0 flex-1">{details}</div>
        </aside>
      )}
      {!beside && <Side side="right" title={title} open={open && !locked} onOpen={next => { if (!next) onClose(); }}><div className="h-full pt-10">{details}</div></Side>}
    </div>
  );
}
