import { createContext, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import type { BeavoryClient, EvalExperimentData } from "@beavory/client";
import { FlaskConicalIcon, Trash2Icon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useScorers } from "@/hooks/use-scorers";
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
export const Note = ({ children }: { children: React.ReactNode }) => <p className="text-sm text-muted-foreground">{children}</p>;
export function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <section aria-label={title} className="flex min-w-0 flex-col gap-2"><h4 className="font-medium">{title}</h4>{children}</section>;
}
export type Scorers = readonly EvalExperimentData["scorers"][number][];
/** What a page of evals shows on a server that has none. */
export function WithEvals({ client, children }: { client: BeavoryClient; children: (scorers: Scorers) => React.ReactNode }) {
  const { value, problem } = useScorers(client);
  if (!value) return problem ? <div className="p-4"><Problem>{problem}</Problem></div> : null;
  if (!value.scorers) return <EmptyState icon={FlaskConicalIcon} title="This server has no evals">Create them with <code>new Evals({"{ agents, scorers }"})</code> from <code>@beavory/evals</code>, give them to <code>new Beavory({"{ evals }"})</code>, then restart the server.</EmptyState>;
  return children(value.scorers);
}

/** Asks before the changes of the open form are dropped; the whole page has one. */
export const Leaving = createContext<{ unsaved: { current: boolean }; leave: (go: () => void) => void }>({ unsaved: { current: false }, leave: go => go() });
export const useLeave = () => useContext(Leaving).leave;
export function useUnsaved(changed: boolean) {
  const { unsaved } = useContext(Leaving);
  useEffect(() => { unsaved.current = changed; return () => { unsaved.current = false; }; }, [unsaved, changed]);
}
/** The question lies above all pages, so it is still there when the form is not. */
export function LeaveGuard({ children }: { children: React.ReactNode }) {
  const unsaved = useRef(false), [leaving, setLeaving] = useState<{ go: () => void } | null>(null);
  const value = useMemo(() => ({ unsaved, leave: (go: () => void) => { if (unsaved.current) setLeaving({ go }); else go(); } }), []);
  return (
    <Leaving value={value}>
      {children}
      {leaving && <Confirm title="Leave without saving?" text="Your changes in this form are lost." action="Leave" onConfirm={async () => leaving.go()} onClose={() => setLeaving(null)} />}
    </Leaving>
  );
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
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={`Delete this ${what}`} onClick={() => setOpen(true)}><Trash2Icon /></Button>
      {open && <Confirm title={`Delete this ${what}?`} text={warning} action="Delete" onConfirm={onRemove} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Asks before something is lost. It stays open with the error when the action fails. */
export function Confirm({ title, text, action, onConfirm, onClose }: { title: string; text: string; action: string; onConfirm: () => Promise<unknown>; onClose: () => void }) {
  const { busy, problem, act } = useAction();
  return (
    <AlertDialog open onOpenChange={open => { if (!open) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader><AlertDialogTitle>{title}</AlertDialogTitle><AlertDialogDescription>{text}</AlertDialogDescription></AlertDialogHeader>
        <Problem>{problem}</Problem>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void act(async () => { await onConfirm(); onClose(); })}>{action}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
