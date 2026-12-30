import { useId, useState } from "react";
import { Trash2Icon } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { errorOf } from "@/lib/chat-store";

/** Runs what a button does, and keeps its error for the place it was pressed. */
export function useAction() {
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState("");
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setProblem("");
    try { await action(); } catch (error) { setProblem(errorOf(error).message); } finally { setBusy(false); }
  };
  return { busy, problem, act };
}

export const Problem = ({ children }: { children: string }) => children && <p role="alert" className="text-sm wrap-anywhere text-destructive">{children}</p>;
export const Empty = ({ children }: { children: React.ReactNode }) => <p className="text-sm text-muted-foreground">{children}</p>;
export function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <section aria-label={title} className="flex min-w-0 flex-col gap-2"><h4 className="font-medium">{title}</h4>{children}</section>;
}
/** The body of a right column, with its buttons always in sight. */
export function PanelForm({ label, onSubmit, footer, children }: { label: string; onSubmit: () => void; footer: React.ReactNode; children: React.ReactNode }) {
  return (
    <form aria-label={label} className="flex h-full min-h-0 flex-col text-sm" onSubmit={event => { event.preventDefault(); onSubmit(); }}>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">{children}</div>
      <div className="flex shrink-0 items-center justify-end gap-2 border-t px-4 py-2">{footer}</div>
    </form>
  );
}

export function Field({ label, help, mono, value, onChange, rows = 2 }: { label: string; help?: string; mono?: boolean; rows?: number; value: string; onChange: (value: string) => void }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Textarea id={id} aria-describedby={help ? id + "-help" : undefined} rows={rows} spellCheck={!mono} className={"max-h-80 " + (mono ? "font-mono text-xs" : "")} value={value} onChange={event => onChange(event.target.value)} />
      {help && <p id={id + "-help"} className="text-xs text-muted-foreground">{help}</p>}
    </div>
  );
}

export function Remove({ what, warning, onRemove }: { what: string; warning: string; onRemove: () => Promise<unknown> }) {
  const { busy, problem, act } = useAction(), [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger render={<Button type="button" variant="ghost" size="icon-sm" aria-label={`Delete this ${what}`} />}><Trash2Icon /></AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader><AlertDialogTitle>Delete this {what}?</AlertDialogTitle><AlertDialogDescription>{warning}</AlertDialogDescription></AlertDialogHeader>
        <Problem>{problem}</Problem>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void act(async () => { await onRemove(); setOpen(false); })}>Delete</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
