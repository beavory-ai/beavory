import { memo, useMemo, useState } from "react";
import { ChevronDownIcon, ListFilterIcon, MoreHorizontalIcon, PlusIcon } from "lucide-react";
import type { ThreadData } from "@beavory/client";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { shouldSend } from "@/lib/composer";
import { routePath } from "@/lib/route";
import { cn } from "@/lib/utils";

export const titleOf = ({ metadata: { title }, id }: Pick<ThreadData, "id" | "metadata">): string => typeof title === "string" && title ? title : "Chat " + id.slice(0, 8);

const ORDERS = { active: "Last active", created: "Date created" } as const;
export type ChatOrder = keyof typeof ORDERS;
const ROW = "rounded-lg px-2 py-1.5 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50";

interface Props {
  agentId: string;
  chats: readonly ThreadData[];
  current: string | null;
  /** The chats that have a run going on. */
  running: ReadonlySet<string>;
  onOpen: (threadId: string) => void;
  onRename: (threadId: string, title: string) => Promise<void>;
  onFork: (threadId: string) => Promise<void>;
  onRemove: (threadId: string) => Promise<void>;
}

/** The chats of one agent, with the way to a new one and to an old one. */
export function ChatsPanel({ stored, problem, onNew, chats, order, onOrder, ...list }: Props & { stored: boolean; problem: string; order: ChatOrder; onOrder: (order: ChatOrder) => void; onNew: () => void }) {
  // The list comes with the last active first.
  const sorted = useMemo(() => order === "created" ? chats.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt)) : chats, [chats, order]);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
      <button type="button" className={cn(ROW, "flex shrink-0 items-center gap-2 text-left hover:bg-muted")} onClick={onNew}><PlusIcon className="size-4 text-muted-foreground" />New</button>
      <Collapsible defaultOpen className="flex min-h-0 flex-1 flex-col gap-1">
        <div className="flex shrink-0 items-center">
          <CollapsibleTrigger className={cn(ROW, "group flex min-w-0 items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground")}>
            Current chats<ChevronDownIcon className="size-3.5 -rotate-90 group-data-panel-open:rotate-0" />
          </CollapsibleTrigger>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-xs" aria-label={"Order of the chats: " + ORDERS[order]} className="mr-1 ml-auto text-muted-foreground" />}><ListFilterIcon /></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-40">
              <DropdownMenuRadioGroup value={order} onValueChange={onOrder}>
                {Object.entries(ORDERS).map(([value, name]) => <DropdownMenuRadioItem closeOnClick key={value} value={value}>{name}</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {problem && <p role="alert" className="px-2 text-sm text-destructive">{problem}</p>}
        <CollapsibleContent className="min-h-0 flex-1 overflow-y-auto">
          {!stored ? <p className="px-2 text-sm text-muted-foreground">This agent does not store its chats.</p>
            : chats.length === 0 && !problem && <p role="status" className="px-2 text-sm text-muted-foreground">No chats yet.</p>}
          <nav aria-label="Chats"><ChatList chats={sorted} {...list} /></nav>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

const ChatList = memo(function ChatList({ agentId, chats, current, running, onOpen, onRename, onFork, onRemove }: Props) {
  const [editing, setEditing] = useState<string | null>(null), [removing, setRemoving] = useState<ThreadData | null>(null);
  return (
    <>
      <ul className="flex flex-col gap-0.5">
        {chats.map(chat => (
          <li key={chat.id} className={cn("group flex items-center rounded-lg hover:bg-muted", chat.id === current && "bg-muted font-medium")}>
            {editing === chat.id ? <Rename title={titleOf(chat)} onDone={title => { setEditing(null); if (title) void onRename(chat.id, title); }} /> : <>
              <a href={routePath({ page: "agents", agentId, threadId: chat.id })} aria-current={chat.id === current ? "page" : undefined}
                className={cn(ROW, "flex min-w-0 flex-1 items-center gap-2")}
                onClick={event => { if (event.metaKey || event.ctrlKey || event.shiftKey) return; event.preventDefault(); onOpen(chat.id); }}>
                <span {...(running.has(chat.id) ? { role: "img", "aria-label": "Running" } : { "aria-hidden": true })} className={cn("size-2 shrink-0 rounded-full", running.has(chat.id) ? "bg-success" : "bg-muted-foreground/40")} />
                <span className="truncate">{titleOf(chat)}</span>
              </a>
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button variant="ghost" size="icon-xs" aria-label={"Options for " + titleOf(chat)}
                  className="mr-1 text-muted-foreground md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:aria-expanded:opacity-100" />}>
                  <MoreHorizontalIcon />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => setEditing(chat.id)}>Rename</DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void onFork(chat.id)}>Fork</DropdownMenuItem>
                  <DropdownMenuItem variant="destructive" onClick={() => setRemoving(chat)}>Delete</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>}
          </li>
        ))}
      </ul>
      <AlertDialog open={removing !== null} onOpenChange={open => { if (!open) setRemoving(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this chat?</AlertDialogTitle>
            <AlertDialogDescription>It disappears from the lists, with its runs. The data stays in your database.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => { const chat = removing!; setRemoving(null); void onRemove(chat.id); }}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
});

/** Enter or leaving the field saves, Escape does not. */
function Rename({ title, onDone }: { title: string; onDone: (title: string | null) => void }) {
  return (
    <Input aria-label="Chat name" autoFocus defaultValue={title} className="h-8" onFocus={event => event.target.select()}
      onBlur={event => { const value = event.target.value.trim(); onDone(value === title ? null : value || null); }}
      onKeyDown={event => {
        if (event.key === "Escape") event.currentTarget.value = title;
        if (shouldSend({ key: event.key, shiftKey: false, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode }) || event.key === "Escape") event.currentTarget.blur();
      }} />
  );
}
