import { ArrowUpIcon, ClockIcon, CornerDownRightIcon, XIcon } from "lucide-react";
import { IconAction } from "@/components/icon-action";
import type { QueuedMessage } from "@/lib/chat-store";

interface Props {
  queue: readonly QueuedMessage[];
  /** How many wait on the server; after a reload the page does not know what those say. */
  count: number;
  onCancel: (id: string) => void;
  /** Missing while no answer runs that could take a message. */
  onSendNow?: (id: string) => Promise<void>;
}

/** The messages behind the running answer, the next one on top. */
export function QueuedMessages({ queue, count, onCancel, onSendNow }: Props) {
  const unknown = count - queue.filter(({ joining }) => !joining).length;
  if (!queue.length && unknown <= 0) return null;
  return (
    <ul aria-label="Waiting messages" className="flex max-h-40 flex-col divide-y overflow-y-auto rounded-lg border text-sm">
      {unknown > 0 && <li className="px-3 py-2 text-muted-foreground">{unknown} waiting, sent before this page was loaded</li>}
      {queue.map(({ id, content, joining }) => {
        const text = content.map(part => part.type === "text" ? part.text : "").join(" ").trim(), files = content.filter(part => part.type !== "text").length;
        return (
          <li key={id} className="flex items-center gap-2 py-1.5 pr-1.5 pl-3">
            {joining ? <CornerDownRightIcon aria-hidden className="size-3.5 shrink-0 text-running" /> : <ClockIcon aria-hidden className="size-3.5 shrink-0 text-warning" />}
            <span className="line-clamp-2 min-w-0 flex-1 wrap-anywhere" title={text}>{text}{files > 0 && <span className="text-muted-foreground"> {files} file{files === 1 ? "" : "s"}</span>}</span>
            {joining ? <span className="shrink-0 pr-1.5 text-xs text-muted-foreground">Read at the next step</span> : <>
              {onSendNow && <IconAction type="button" label="Send now" hint="The running answer reads it at its next step" onClick={() => void onSendNow(id)}><ArrowUpIcon /></IconAction>}
              <IconAction type="button" label="Cancel this message" onClick={() => onCancel(id)}><XIcon /></IconAction>
            </>}
          </li>
        );
      })}
    </ul>
  );
}
