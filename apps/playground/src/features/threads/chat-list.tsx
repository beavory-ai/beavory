import { memo, useState } from "react";
import { MoreHorizontalIcon } from "lucide-react";
import type { ThreadData } from "@beavory/client";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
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
  onRemove: (threadId: string) => Promise<void>;
}

export const ChatList = memo(function ChatList({ agentId, chats, current, onOpen, onRename, onRemove }: Props) {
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
