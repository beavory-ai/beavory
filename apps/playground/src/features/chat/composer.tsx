import { useRef, useState, type ReactNode } from "react";
import { ArrowUpIcon, PlusIcon, SquareIcon, XIcon } from "lucide-react";
import { PromptInput, PromptInputButton, PromptInputFooter, PromptInputHeader, PromptInputTextarea, PromptInputTools } from "@/components/ai-elements/prompt-input";
import { Attachment, AttachmentAction, AttachmentActions, AttachmentContent, AttachmentDescription, AttachmentGroup, AttachmentTitle } from "@/components/ui/attachment";
import { errorOf } from "@/lib/chat-store";
import { readFiles, shouldSend, type Attachment as Item } from "@/lib/composer";

const KIB = 1024;

interface Props {
  running: boolean;
  onSend: (text: string, files: readonly Item[]) => Promise<void>;
  onStop: () => Promise<void>;
  /** What stands beside the send button; `attempt` shows the error of an action. */
  controls: (attempt: (action: () => Promise<void>) => Promise<void>) => ReactNode;
  children?: ReactNode;
}

export function Composer({ running, onSend, onStop, controls, children }: Props) {
  const [text, setText] = useState(""), [files, setFiles] = useState<readonly Item[]>([]);
  const [problem, setProblem] = useState(""), [busy, setBusy] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  /** The files as they are now, for an action that started before the last render. */
  const held = useRef<readonly Item[]>([]), reading = useRef(Promise.resolve());
  const hold = (next: readonly Item[]) => { held.current = next; setFiles(next); };
  const empty = !text.trim() && !files.length;
  const attempt = async (action: () => Promise<void>) => {
    setProblem("");
    try { await action(); } catch (error) { setProblem(errorOf(error).message); }
  };
  // One after the other, so each counts the files before it.
  const attach = (added: readonly File[]) => reading.current = reading.current.then(() => attempt(async () => {
    const read = await readFiles(added, held.current.reduce((total, file) => total + file.bytes, 0));
    hold([...held.current, ...read]);
  }));
  // The text stays in the box until the server has it, and what was written meanwhile stays too.
  const send = () => attempt(async () => {
    if (empty || busy) return;
    setBusy(true);
    try { await onSend(text, files); setText(now => now === text ? "" : now); hold(held.current.filter(file => !files.includes(file))); } finally { setBusy(false); }
  });
  return (
    <form className="flex flex-col gap-2" onSubmit={event => { event.preventDefault(); void send(); }}
      onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); void attach([...event.dataTransfer.files]); } }}>
      {children}
      {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
      <PromptInput>
        {files.length > 0 && (
          <PromptInputHeader>
            <AttachmentGroup>
              {files.map((file, index) => (
                <Attachment key={index} size="sm">
                  <AttachmentContent>
                    <AttachmentTitle>{file.name}</AttachmentTitle>
                    <AttachmentDescription>{Math.ceil(file.bytes / KIB)} KB</AttachmentDescription>
                  </AttachmentContent>
                  <AttachmentActions>
                    <AttachmentAction aria-label={"Remove " + file.name} onClick={() => hold(files.filter(other => other !== file))}><XIcon /></AttachmentAction>
                  </AttachmentActions>
                </Attachment>
              ))}
            </AttachmentGroup>
          </PromptInputHeader>
        )}
        {/* 16px on phones: Safari zooms into anything smaller. */}
        <PromptInputTextarea aria-label="Message" placeholder="Input for the agent" autoFocus className="text-[16px] md:text-sm"
          value={text} onChange={event => setText(event.target.value)}
          onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); void attach([...event.clipboardData.files]); } }}
          onKeyDown={event => {
            if (!shouldSend({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) return;
            event.preventDefault();
            void send();
          }} />
        <PromptInputFooter>
          <PromptInputTools>
            <PromptInputButton variant="outline" className="rounded-full" aria-label="Attach files" onClick={() => picker.current?.click()}><PlusIcon /></PromptInputButton>
            <input ref={picker} type="file" multiple hidden onChange={event => { void attach([...event.target.files ?? []]); event.target.value = ""; }} />
          </PromptInputTools>
          <PromptInputTools>
            {controls(attempt)}
            {running && <PromptInputButton variant="outline" className="rounded-full" aria-label="Stop" onClick={() => void attempt(onStop)}><SquareIcon className="fill-current" /></PromptInputButton>}
            <PromptInputButton type="submit" variant="default" className="rounded-full" aria-label="Send" disabled={empty || busy}><ArrowUpIcon /></PromptInputButton>
          </PromptInputTools>
        </PromptInputFooter>
      </PromptInput>
    </form>
  );
}
