import { useState, type ReactNode } from "react";
import { ListTreeIcon, PencilIcon } from "lucide-react";
import { Reasoning } from "@/components/ai-elements/reasoning";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Json } from "@/features/chat/code";
import { Markdown } from "@/features/chat/markdown";
import { Media } from "@/features/chat/media";
import { ToolStep } from "@/features/chat/tool-step";
import { shouldSend } from "@/lib/composer";
import type { AnswerPart, Entry } from "@/lib/transcript";

type EntryOf<K extends Entry["kind"]> = Extract<Entry, { kind: K }>;

/** Input and output of the agent under each other, as in a log, not as two people talking. */
function Row({ role, action, children }: { role: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={role} className="group/row flex min-w-0 flex-col gap-2">
      <div className="flex h-6 items-center justify-between text-xs font-medium text-muted-foreground"><h3>{role}</h3>{action}</div>
      {children}
    </section>
  );
}

/** `running`: this is the answer the agent is writing now. */
export function AnswerMessage({ entry, running, onShowRun }: { entry: EntryOf<"answer">; running: boolean; onShowRun?: () => void }) {
  return (
    <Row role="Agent" action={onShowRun && <Button variant="ghost" size="xs" className="font-normal text-muted-foreground" onClick={onShowRun}><ListTreeIcon />Show trace</Button>}>
      {entry.parts.map((part, index) => <AnswerPartView key={index} part={part} last={running && index === entry.parts.length - 1} />)}
    </Row>
  );
}

function AnswerPartView({ part, last }: { part: AnswerPart; last: boolean }) {
  switch (part.type) {
    case "text": return part.text ? <Markdown text={part.text} /> : null;
    case "tool": return <ToolStep tool={part} />;
    case "reasoning": return part.text ? <Reasoning isStreaming={last}><Markdown text={part.text} /></Reasoning> : null;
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
    <Row role="User">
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
    </Row>
  );
  return (
    <Row role="User" action={onEdit && (
      <Button variant="ghost" size="icon-xs" aria-label="Edit message" onClick={() => setDraft(text)}
        className="text-muted-foreground md:opacity-0 md:group-hover/row:opacity-100 md:focus-visible:opacity-100"><PencilIcon /></Button>
    )}>
      {entry.parts.map((part, index) => part.type === "text" ? <p key={index} className="rounded-md bg-muted px-3 py-2 text-sm whitespace-pre-wrap wrap-anywhere">{part.text}</p>
        : part.type === "data" ? <Json key={index} title="Data" value={part.data} />
          : "mediaType" in part ? <Media key={index} {...part} /> : null)}
    </Row>
  );
}
