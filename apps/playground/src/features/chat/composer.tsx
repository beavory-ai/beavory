import { useRef, useState, type ReactNode } from "react";
import { ArrowUpIcon, ChevronDownIcon, PaperclipIcon, SquareIcon, XIcon } from "lucide-react";
import type { ModelInfo } from "@beavory/client";
import { Attachment, AttachmentAction, AttachmentActions, AttachmentContent, AttachmentDescription, AttachmentGroup, AttachmentTitle } from "@/components/ui/attachment";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group";
import { errorOf } from "@/lib/chat-store";
import { readFiles, shouldSend, type Attachment as Item } from "@/lib/composer";

const KIB = 1024;

interface Props {
  running: boolean;
  models: readonly ModelInfo[];
  modelId: string | null;
  onModel: (id: string) => void;
  onSend: (text: string, files: readonly Item[]) => Promise<void>;
  onStop: () => Promise<void>;
  children?: ReactNode;
}

export function Composer({ running, models, modelId, onModel, onSend, onStop, children }: Props) {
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
      <InputGroup className="h-auto rounded-2xl bg-card dark:bg-card">
        {files.length > 0 && (
          <InputGroupAddon align="block-start">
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
          </InputGroupAddon>
        )}
        <InputGroupTextarea aria-label="Message" placeholder="Message the agent" rows={1} autoFocus className="max-h-52 min-h-11 px-4 pt-3 text-base md:text-sm"
          value={text} onChange={event => setText(event.target.value)}
          onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); void attach([...event.clipboardData.files]); } }}
          onKeyDown={event => {
            if (!shouldSend({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) return;
            event.preventDefault();
            void send();
          }} />
        <InputGroupAddon align="block-end">
          <InputGroupButton size="icon-sm" aria-label="Attach files" onClick={() => picker.current?.click()}><PaperclipIcon /></InputGroupButton>
          <input ref={picker} type="file" multiple hidden onChange={event => { void attach([...event.target.files ?? []]); event.target.value = ""; }} />
          {models.length > 1 && (
            <DropdownMenu>
              <DropdownMenuTrigger render={<InputGroupButton size="sm" aria-label="Model" className="min-w-0" />}>
                <span className="truncate">{models.find(model => model.id === modelId)?.name ?? models[0]!.name}</span><ChevronDownIcon />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-80 w-auto max-w-[90vw]">
                <DropdownMenuRadioGroup value={modelId ?? models[0]!.id} onValueChange={onModel}>
                  {models.map(model => <DropdownMenuRadioItem key={model.id} value={model.id}>{model.name}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <div className="ml-auto flex gap-1.5">
            {running && <InputGroupButton size="icon-sm" variant="outline" aria-label="Stop" onClick={() => void attempt(onStop)}><SquareIcon className="fill-current" /></InputGroupButton>}
            <InputGroupButton size="icon-sm" type="submit" variant="default" aria-label="Send" disabled={empty || busy}><ArrowUpIcon /></InputGroupButton>
          </div>
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
}
