import { useState } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Json } from "@/features/chat/code";
import { Markdown } from "@/features/chat/markdown";
import { Media } from "@/features/chat/media";
import { Pretty } from "@/features/chat/pretty";
import { clock, json, time, tokens } from "@/lib/format";
import type { ModelRequestView } from "@/lib/model-request";
import { answerTokens, type Run } from "@/lib/run-tree";
import type { Part } from "@/lib/transcript";

export type StoredMessage = ModelRequestView["messages"][number];
interface BoxPart { title: string; used?: number | null; open?: boolean; preview: string; body: React.ReactNode }
const ROLES = { system: "System", user: "User", assistant: "Assistant", tool: "Tool result" } as const;
const MAX_PREVIEW_CHARS = 160;

/** Something of a call that opens to all of it. `place` is where it is in the box around it, such as `1/2`. */
export function Box({ title, used = null, at, preview, place, open: first = false, children }: { title: string; used?: number | null; /** When it came. */ at?: string; preview?: string; place?: string; open?: boolean; children: React.ReactNode }) {
  const [open, setOpen] = useState(first);
  return (
    <Collapsible open={open} onOpenChange={setOpen} role="group" aria-label={title} className="min-w-0 rounded-md border">
      <CollapsibleTrigger className="flex min-h-9 w-full min-w-0 items-center gap-2 rounded-md px-3 py-1.5 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50">
        {!place && <Arrow open={open} />}
        <span className="max-w-1/2 shrink-0 truncate font-medium">{title}</span>
        {used !== null && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{tokens(used)} tokens</span>}
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{!open && preview}</span>
        {at && <time dateTime={at} title={time(at)} className="shrink-0 text-xs text-muted-foreground tabular-nums">{clock(at)}</time>}
        {place && <><span className="text-xs text-muted-foreground tabular-nums">{place}</span><Arrow open={open} /></>}
      </CollapsibleTrigger>
      <CollapsibleContent className="flex min-w-0 flex-col gap-2 border-t p-3">{children}</CollapsibleContent>
    </Collapsible>
  );
}
const Arrow = ({ open }: { open: boolean }) => open ? <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />;

/** One part is there at once; of more, each has a box of its own. */
function Parts({ parts, plain }: { parts: readonly BoxPart[]; plain: boolean }) {
  if (parts.length === 1 && plain) return parts[0]!.body;
  return parts.map(({ title, used, open, preview, body }, index) => <Box key={index} title={title} used={used} open={open} preview={preview} place={`${index + 1}/${parts.length}`}>{body}</Box>);
}

/** What the agent and the chat tell the model before the messages. */
export function SystemBox({ instructions }: { instructions: ModelRequestView["instructions"] }) {
  const parts = instructions.filter(({ content }) => content).map(({ from, id, content }) => ({ title: from === "agent" ? id : `${id} (this chat)`, preview: content.slice(0, MAX_PREVIEW_CHARS), body: <Pretty value={content} /> }));
  return parts.length > 0 && <Box title={ROLES.system} preview={parts[0]!.preview}><Parts parts={parts} plain /></Box>;
}

/** `run` knows the tokens and the time of a message; providers count only what a call wrote, not the other messages one by one. */
export function MessageBox({ message: { id, role, content }, run, title = ROLES[role], open }: { message: StoredMessage; run?: Run; title?: string; open?: boolean }) {
  // The thoughts stand for a message only when it says nothing else.
  const said = content.filter(({ type }) => type !== "reasoning"), thoughts = content.length - said.length, usage = run?.usage.get(id);
  const parts = content.map((part): BoxPart => ({ ...partOf(part, role === "assistant"), used: !usage || thoughts !== 1 ? null : part.type === "reasoning" ? usage.reasoningOutputTokens : said.length === 1 ? answerTokens(usage) : null, open: part.type !== "reasoning", preview: preview(part) }));
  return <Box title={title} used={usage?.outputTokens} at={run?.times.get(id)} open={open} preview={(said.length ? said : content).map(preview).join(" ")}><Parts parts={parts} plain={said.length === 1 && said[0]!.type !== "tool-call"} /></Box>;
}

function partOf(part: Part, answer: boolean): { title: string; body: React.ReactNode } {
  switch (part.type) {
    case "text": return answer ? { title: "Completion", body: <Markdown text={part.text} /> } : { title: "Text", body: <Pretty value={part.text} /> };
    case "reasoning": return { title: "Reasoning", body: <Markdown text={part.text} /> };
    case "tool-call": return { title: `Calls ${part.toolName}`, body: <Json only="Pretty" title="Arguments" value={part.arguments} /> };
    case "data": return { title: "Data", body: <Json only="Pretty" title="Data" value={part.data} /> };
    default: return { title: "File", body: <Media {...part} /> };
  }
}
/** A part of a message in one line. */
function preview(part: Part): string {
  switch (part.type) {
    case "text": case "reasoning": return part.text.slice(0, MAX_PREVIEW_CHARS);
    case "tool-call": return `Calls ${part.toolName}`;
    case "data": return json(part.data, 0).slice(0, MAX_PREVIEW_CHARS);
    default: return part.mediaType;
  }
}
