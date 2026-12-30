import { useState, type ComponentProps, type ReactNode } from "react";
import { ListTreeIcon, PencilIcon, RefreshCwIcon } from "lucide-react";
import { Reasoning } from "@/components/ai-elements/reasoning";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { CodeBlockCopyButton } from "@/components/ui/code-block";
import { Message, MessageContent, MessageFooter } from "@/components/ui/message";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Json } from "@/features/chat/code";
import { Markdown } from "@/features/chat/markdown";
import { Media } from "@/features/chat/media";
import { ToolStep } from "@/features/chat/tool-step";
import { shouldSend } from "@/lib/composer";
import { splitAnswer, stepsTitle, type AnswerPart, type Entry } from "@/lib/transcript";

type EntryOf<K extends Entry["kind"]> = Extract<Entry, { kind: K }>;

interface AnswerActions {
  /** Without a run nothing is known of its time and nobody can judge it. */
  run?: ReactNode;
  onAgain?: () => Promise<unknown>;
  onShowRun?: () => void;
}

/** `running`: this is the answer the agent is writing now. */
export function AnswerMessage({ entry, running, ...actions }: { entry: EntryOf<"answer">; running: boolean } & AnswerActions) {
  const { steps, answer } = splitAnswer(entry.parts), active = running && !answer.includes(entry.parts.at(-1)!);
  return (
    <section aria-label="Agent">
      <Message>
        <MessageContent>
          {steps.length > 0 && <Reasoning title={stepsTitle(steps, active)} isStreaming={active}>{steps.map((part, index) => <AnswerPartView key={index} part={part} />)}</Reasoning>}
          {answer.map((part, index) => <AnswerPartView key={index} part={part} />)}
          {!running && <Actions text={answer.flatMap(part => part.type === "text" ? [part.text] : []).join("\n\n")} {...actions} />}
        </MessageContent>
      </Message>
    </section>
  );
}

function Actions({ text, run, onAgain, onShowRun }: { text: string } & AnswerActions) {
  const [busy, setBusy] = useState(false);
  return (
    <MessageFooter className="-ml-1.5 flex-wrap gap-0.5 px-0 font-normal">
      {text && <CodeBlockCopyButton value={text} />}
      {onAgain && <Action label="Run again" hint="Runs the same message in a copy. This chat stays as it is." disabled={busy} onClick={() => { setBusy(true); void onAgain().finally(() => setBusy(false)); }}><RefreshCwIcon /></Action>}
      {onShowRun && <Action label="Show trace" hint="Show trace" onClick={onShowRun}><ListTreeIcon /></Action>}
      {run}
    </MessageFooter>
  );
}

function Action({ label, hint, ...props }: { label: string; hint: string } & ComponentProps<typeof Button>) {
  return <Tooltip><TooltipTrigger render={<Button variant="ghost" size="icon-xs" aria-label={label} {...props} />} /><TooltipContent>{hint}</TooltipContent></Tooltip>;
}

function AnswerPartView({ part }: { part: AnswerPart }) {
  switch (part.type) {
    case "text": return <Markdown text={part.text} />;
    case "reasoning": return <div className="*:text-muted-foreground!"><Markdown text={part.text} /></div>;
    case "tool": return <ToolStep tool={part} />;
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
    <section aria-label="User">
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
    </section>
  );
  return (
    <section aria-label="User" className="group/row">
      <Message align="end">
        <div className="flex max-w-[80%] min-w-0 flex-col items-end gap-2">
          {entry.parts.map((part, index) => part.type === "text" ? <Bubble key={index} variant="muted" align="end" className="max-w-full"><BubbleContent className="whitespace-pre-wrap wrap-anywhere">{part.text}</BubbleContent></Bubble>
            : part.type === "data" ? <Json key={index} title="Data" value={part.data} />
              : "mediaType" in part ? <Media key={index} {...part} /> : null)}
        </div>
        {onEdit && <Button variant="ghost" size="icon-xs" aria-label="Edit message" onClick={() => setDraft(text)}
          className="self-center text-muted-foreground md:opacity-0 md:group-hover/row:opacity-100 md:focus-visible:opacity-100"><PencilIcon /></Button>}
      </Message>
    </section>
  );
}
