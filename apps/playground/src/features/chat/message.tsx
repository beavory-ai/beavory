import { useState } from "react";
import { BrainIcon, ListTreeIcon, PencilIcon } from "lucide-react";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Message, MessageContent, MessageFooter } from "@/components/ui/message";
import { Textarea } from "@/components/ui/textarea";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceIcon, TraceTitle } from "@/components/ui/trace";
import { Json } from "@/features/chat/code";
import { Markdown } from "@/features/chat/markdown";
import { Media } from "@/features/chat/media";
import { ToolStep } from "@/features/chat/tool-step";
import { shouldSend } from "@/lib/composer";
import type { AnswerPart, Entry, Part } from "@/lib/transcript";

type EntryOf<K extends Entry["kind"]> = Extract<Entry, { kind: K }>;

export function AnswerMessage({ entry, onShowRun }: { entry: EntryOf<"answer">; onShowRun?: () => void }) {
  return (
    <Message>
      <MessageContent>
        {entry.parts.map((part, index) => <AnswerPartView key={index} part={part} />)}
        {onShowRun && (
          <MessageFooter className="px-0">
            <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={onShowRun}><ListTreeIcon />Show run</Button>
          </MessageFooter>
        )}
      </MessageContent>
    </Message>
  );
}

function AnswerPartView({ part }: { part: AnswerPart }) {
  switch (part.type) {
    case "text": return part.text ? <Markdown text={part.text} /> : null;
    case "tool": return <Trace><ToolStep tool={part} /></Trace>;
    case "reasoning": return part.text ? (
      <Trace>
        <TraceCollapsible>
          <TraceCollapsibleTrigger><TraceIcon><BrainIcon /></TraceIcon><TraceTitle>Reasoning</TraceTitle></TraceCollapsibleTrigger>
          <TraceCollapsibleContent><Markdown text={part.text} /></TraceCollapsibleContent>
        </TraceCollapsible>
      </Trace>
    ) : null;
    case "data": return <Json title="Data" value={part.data} />;
    default: return <Media {...part} />;
  }
}

/** `onEdit` sends the new text in a copy of the chat; without it the message cannot be edited. */
export function UserMessage({ entry, onEdit }: { entry: EntryOf<"user">; onEdit?: (text: string) => Promise<void> }) {
  const text = entry.parts.map(part => part.type === "text" ? part.text : "").join("");
  const [draft, setDraft] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const send = async () => {
    if (busy || !draft?.trim()) return;
    setBusy(true);
    // The screen says what went wrong; the text stays.
    try { await onEdit!(draft); setDraft(null); } catch { /* shown */ } finally { setBusy(false); }
  };
  if (draft !== null && onEdit) return (
    <form className="flex flex-col gap-2" onSubmit={event => { event.preventDefault(); void send(); }}>
      <Textarea aria-label="Edit message" autoFocus value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={event => {
        if (event.key === "Escape") setDraft(null);
        if (shouldSend({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); }
      }} />
      <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
        <span className="mr-auto">Sends in a copy. This chat stays as it is.</span>
        <Button type="button" variant="ghost" size="sm" onClick={() => setDraft(null)}>Cancel</Button>
        <Button type="submit" size="sm" disabled={busy}>Send</Button>
      </div>
    </form>
  );
  return (
    <Message align="end">
      <MessageContent className="w-auto max-w-[80%]">
        {entry.parts.map((part, index) => <UserPart key={index} part={part} />)}
      </MessageContent>
      {onEdit && (
        <Button variant="ghost" size="icon-sm" aria-label="Edit message" onClick={() => setDraft(text)}
          className="mt-0.5 text-muted-foreground md:opacity-0 md:group-hover/message:opacity-100 md:focus-visible:opacity-100"><PencilIcon /></Button>
      )}
    </Message>
  );
}

function UserPart({ part }: { part: Part }) {
  if (part.type === "text") return (
    <Bubble variant="secondary" align="end" className="max-w-full"><BubbleContent className="whitespace-pre-wrap wrap-anywhere">{part.text}</BubbleContent></Bubble>
  );
  if (part.type === "data") return <Json title="Data" value={part.data} />;
  return "mediaType" in part ? <Media {...part} /> : null;
}
