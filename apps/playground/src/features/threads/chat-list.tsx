import { memo, useMemo, useState } from "react";
import { MoreHorizontalIcon, PlusIcon, SearchIcon } from "lucide-react";
import type { ThreadData } from "@beavory/client";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { shouldSend } from "@/lib/composer";
import { routePath } from "@/lib/route";
import { cn } from "@/lib/utils";

export const titleOf = ({ metadata: { title }, id }: Pick<ThreadData, "id" | "metadata">): string => typeof title === "string" && title ? title : "Chat " + id.slice(0, 8);

interface Props {
  agentId: string;
  chats: readonly ThreadData[];
  current: string | null;
  onOpen: (threadId: string) => void;
  onRename: (threadId: string, title: string) => Promise<void>;
  onFork: (threadId: string) => Promise<void>;
  onRemove: (threadId: string) => Promise<void>;
}

/** The chats of one agent, with the way to a new one and to an old one. */
export function ChatsPanel({ stored, problem, onNew, chats, ...list }: Props & { stored: boolean; problem: string; onNew: () => void }) {
  const [search, setSearch] = useState(""), wanted = search.trim().toLowerCase();
  const found = useMemo(() => wanted ? chats.filter(chat => titleOf(chat).toLowerCase().includes(wanted)) : chats, [chats, wanted]);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
      <Button variant="outline" size="sm" className="shrink-0 self-start" onClick={onNew}><PlusIcon />New chat</Button>
      {chats.length > 0 && (
        <InputGroup className="w-46 shrink-0">
          <InputGroupAddon><SearchIcon /></InputGroupAddon>
          <InputGroupInput type="search" aria-label="Search chats" placeholder="Search" value={search} onChange={event => setSearch(event.target.value)} />
        </InputGroup>
      )}
      {problem && <p role="alert" className="px-2 text-sm text-destructive">{problem}</p>}
      {!stored ? <p className="px-2 text-sm text-muted-foreground">This agent does not store its chats.</p>
        : found.length === 0 && !problem && <p role="status" className="px-2 text-sm text-muted-foreground">{wanted ? "No chat has this name." : "No chats yet."}</p>}
      <nav aria-label="Chats" className="min-h-0 flex-1 overflow-y-auto"><ChatList chats={found} {...list} /></nav>
    </div>
  );
}

const ChatList = memo(function ChatList({ agentId, chats, current, onOpen, onRename, onFork, onRemove }: Props) {
  const [editing, setEditing] = useState<string | null>(null), [removing, setRemoving] = useState<ThreadData | null>(null);
  return (
    <>
      <ul className="flex flex-col gap-0.5">
        {chats.map(chat => (
          <li key={chat.id} className={cn("group flex items-center rounded-lg hover:bg-muted", chat.id === current && "bg-muted font-medium")}>
            {editing === chat.id ? <Rename title={titleOf(chat)} onDone={title => { setEditing(null); if (title) void onRename(chat.id, title); }} /> : <>
              <a href={routePath({ page: "agents", agentId, threadId: chat.id })} aria-current={chat.id === current ? "page" : undefined}
                className="min-w-0 flex-1 truncate rounded-lg px-2 py-1.5 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                onClick={event => { if (event.metaKey || event.ctrlKey || event.shiftKey) return; event.preventDefault(); onOpen(chat.id); }}>
                {titleOf(chat)}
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
