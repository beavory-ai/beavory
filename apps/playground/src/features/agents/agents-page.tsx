import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRightIcon, PanelLeftIcon, PanelRightIcon, PlusIcon } from "lucide-react";
import type { AgentInfo, ThreadData } from "@beavory/client";
import { Bar } from "@/components/bar";
import { Lane } from "@/components/lane";
import { Side } from "@/components/side";
import { Button } from "@/components/ui/button";
import { ChatScreen } from "@/features/chat/chat-screen";
import { AgentPanel, type Settings } from "@/features/inspector/agent-panel";
import { RunPanel } from "@/features/inspector/run-panel";
import { ChatList, titleOf } from "@/features/threads/chat-list";
import { DETAILS_BESIDE } from "@/features/system/split";
import { useMedia } from "@/hooks/use-media";
import { usePicked, useStore } from "@/hooks/use-store";
import { errorOf, isRunning, type Chat, type ChatStore, type SendOptions } from "@/lib/chat-store";
import type { Connection } from "@/lib/connection";
import { describeForm, readForm } from "@/lib/json-form";
import { routePath, type Route } from "@/lib/route";

/** From here there is room for all lanes; below, the chats and the configuration take turns. */
const ROOMY = "(min-width: 80rem)";
export interface Open { agentId: string; chat: Chat; key: number }

interface Props {
  connection: Connection; store: ChatStore; agents: readonly AgentInfo[]; agent: AgentInfo; open: Open;
  /** Whether it is the page to see: under another one it keeps the chat and its draft. */
  active: boolean;
  show: (route: Route, chat?: Chat, replace?: boolean) => void;
  settings: Settings; onSettings: (settings: Partial<Settings>) => void;
}

/** Runs one agent. Two areas lie beside each other: the chat with the list of chats, and the configuration with the trace. */
export function AgentsPage({ connection, store, agents, agent, open: { chat, key }, active, show, settings, onSettings }: Props) {
  const state = useStore(connection);
  // Not the whole chat, which changes with every word.
  const threadId = usePicked(chat, view => view.threadId), running = usePicked(chat, view => isRunning(view.state));
  const [chats, setChats] = useState<readonly ThreadData[]>([]), [problem, setProblem] = useState("");
  const beside = useMedia(DETAILS_BESIDE), roomy = useMedia(ROOMY);
  const [chatsOpen, setChatsOpen] = useState(roomy), [chatOpen, setChatOpen] = useState(true), [detailsOpen, setDetailsOpen] = useState(false);
  const [panes, setPanes] = useState({ agent: true, trace: true }), [sheet, setSheet] = useState<"chats" | "details" | null>(null);
  const chatsShown = chatsOpen && (roomy || !detailsOpen);
  const openChats = (open: boolean) => { setChatsOpen(open); if (open && !roomy) setDetailsOpen(false); };
  // One of the two areas is always open.
  const openChat = (open: boolean) => { setChatOpen(open); if (!open) setDetailsOpen(true); };
  const openLane = (open: boolean) => { setDetailsOpen(open); if (!open) setChatOpen(true); };
  const [shown, setShown] = useState<readonly string[]>([]);
  const stored = agent.links.sessions !== undefined, online = state.status === "ready", locked = state.status === "unauthorized";

  const at = (id: string | null): Route => ({ page: "agents", agentId: agent.id, threadId: id });

  // A new chat has an address once the server stored it.
  useEffect(() => { if (active && threadId !== null && location.pathname !== routePath(at(threadId))) show(at(threadId), chat, true); }, [chat, threadId, active]);
  // A new run is the one to look at.
  useEffect(() => { if (running) setShown([]); }, [running]);
  const asked = useRef(0);
  const refresh = useCallback(async () => {
    // Only the last question counts: answers may arrive in another order.
    const turn = ++asked.current, last = () => turn === asked.current;
    if (!stored) { setChats([]); return; }
    try { const list = await store.list(agent); if (last()) { setChats(list); setProblem(""); } }
    catch (error) { if (last()) setProblem(errorOf(error).message); }
  }, [agent, store, stored]);
  useEffect(() => { if (online) void refresh(); }, [refresh, threadId, running, online]);

  /** Whether it worked. */
  const change = async (action: Promise<void>): Promise<boolean> => {
    try { await action; } catch (error) { setProblem(errorOf(error).message); return false; }
    await refresh();
    return true;
  };
  const go = (route: Route, chat?: Chat) => {
    setSheet(null);
    show(route, chat);
  };
  // One that lost its place, on a wider window or under another page, does not come back by itself.
  useEffect(() => { if (beside || !active) setSheet(null); }, [beside, active]);
  const openDetails = (panes: { agent: boolean; trace: boolean }) => { setPanes(panes); if (beside) setDetailsOpen(true); else setSheet("details"); };
  // The list and a message under way outlive a render, so both call the latest version of what they were given.
  const latest = useRef({ refresh, open: (_id: string) => { }, rename: async (_id: string, _title: string) => { }, remove: async (_id: string) => { } });
  latest.current = {
    refresh,
    open: id => go(at(id)),
    rename: async (id, title) => { await change(store.rename(agent, id, title)); },
    remove: async id => { if (await change(store.remove(agent, id)) && id === chat.get().threadId) show(at(null)); },
  };
  const [actions] = useState(() => ({
    onOpen: (id: string) => latest.current.open(id), onRename: (id: string, title: string) => latest.current.rename(id, title), onRemove: (id: string) => latest.current.remove(id),
  }));
  const options = (): SendOptions => {
    const form = agent.contextJsonSchema && describeForm(agent.contextJsonSchema), profile = settings.model?.profile;
    try {
      const context = form ? readForm(form, settings.context) : undefined;
      return {
        ...(profile ? { model: { providerId: profile.providerId, modelId: profile.modelId } } : {}),
        ...(settings.effort ? { modelOptions: settings.effort.options } : {}),
        ...(context === undefined ? {} : { context: context as SendOptions["context"] }),
      };
    } catch (error) {
      openDetails({ agent: true, trace: false });
      throw error;
    }
  };
  const current = chats.find(({ id }) => id === threadId), title = threadId === null ? "New chat" : titleOf(current ?? { id: threadId, metadata: {} });
  const startNew = () => go(at(null), store.open(agent, null, true));
  const chatList = (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
      {problem && <p role="alert" className="px-2 text-sm text-destructive">{problem}</p>}
      {!stored ? <p className="px-2 text-sm text-muted-foreground">This agent does not store its chats.</p> : chats.length === 0 && !problem && <p className="px-2 text-sm text-muted-foreground">No chats yet.</p>}
      <nav aria-label="Chats" className="min-h-0 flex-1 overflow-y-auto"><ChatList agentId={agent.id} chats={chats} current={threadId} {...actions} /></nav>
    </div>
  );
  /** Beside each other when they have the page for themselves. */
  const across = beside && !chatOpen;
  const details = (
    <div className={"flex min-h-0 flex-1 " + (across ? "" : "flex-col")}>
      <Pane title="Agent" open={panes.agent} onOpen={agent => setPanes({ ...panes, agent })} fixed={across} className={across ? "w-96 shrink-0 border-r" : "min-h-0 flex-1"}>
        <div className="h-full overflow-y-auto p-3"><AgentPanel client={connection.client} store={store} agents={agents} agent={agent} onAgent={agentId => go({ page: "agents", agentId, threadId: null })} settings={settings} onSettings={onSettings} /></div>
      </Pane>
      <Pane title="Trace" open={panes.trace} onOpen={trace => setPanes({ ...panes, trace })} fixed={across} className="min-h-0 min-w-0 flex-1"><RunPanel key={key} chat={chat} stored={stored} shown={shown} /></Pane>
    </div>
  );
  return (
    <>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col" hidden={!active}>
        <Bar title={beside ? agent.id : title}>
          {!beside && <>
            <Button variant="ghost" size="icon-sm" aria-label="Chats" onClick={() => setSheet("chats")}><PanelLeftIcon /></Button>
            <Button variant="ghost" size="icon-sm" aria-label="Configuration" onClick={() => setSheet("details")}><PanelRightIcon /></Button>
          </>}
        </Bar>
        <div className="flex min-h-0 flex-1 divide-x">
          {beside && <Lane title="Chats" hidden={!chatOpen} open={chatsShown} onOpen={openChats} className="w-60 shrink-0"
            action={<Button variant={chatsShown ? "outline" : "ghost"} size={chatsShown ? "xs" : "icon-sm"} aria-label="New chat" onClick={startNew}><PlusIcon />{chatsShown && "New chat"}</Button>}>{chatList}</Lane>}
          <Lane title="Chat" heading={title} bare={!beside} open={!beside || chatOpen} onOpen={openChat} className="flex-1">
            <ChatScreen key={key} agent={agent} chat={chat} store={store} options={options} settings={settings} onSettings={onSettings} onSent={() => void latest.current.refresh()}
              onEdited={copy => show(at(copy.get().threadId), copy)}
              onShowRun={ids => { setShown(ids); openDetails({ agent: false, trace: true }); }} />
          </Lane>
          {beside && <Lane title="Configuration" side="right" open={detailsOpen} onOpen={openLane} className={chatOpen ? "w-96 shrink-0 xl:w-md" : "flex-1"}>{detailsOpen && details}</Lane>}
        </div>
      </main>
      {/* Sheets lie above everything, the sign-in too. */}
      {!beside && <>
        <Side side="left" title="Chats" open={sheet === "chats" && !locked && active} onOpen={open => setSheet(open ? "chats" : null)}><div className="flex h-full min-h-0 flex-col"><Button variant="outline" size="sm" className="mx-3 mt-2 justify-start" onClick={startNew}><PlusIcon />New chat</Button>{chatList}</div></Side>
        <Side side="right" title="Configuration" open={sheet === "details" && !locked && active} onOpen={open => setSheet(open ? "details" : null)}><div className="flex h-full min-h-0 flex-col pt-10">{details}</div></Side>
      </>}
    </>
  );
}

/** One of the two parts of a lane, below each other; `fixed` when there is no need to fold it. */
function Pane({ title, open, onOpen, fixed, className, children }: { title: string; open: boolean; onOpen: (open: boolean) => void; fixed: boolean; className: string; children: React.ReactNode }) {
  const shown = open || fixed;
  return (
    <section aria-label={title} className={"flex flex-col " + (shown ? className : "shrink-0")}>
      {fixed ? <h4 className="flex h-9 shrink-0 items-center border-b bg-muted/50 px-3 text-sm font-medium">{title}</h4> : (
        <button type="button" aria-expanded={open} onClick={() => onOpen(!open)} className="flex h-9 shrink-0 items-center gap-1.5 border-b bg-muted/50 px-3 text-sm font-medium outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset">
          <ChevronRightIcon className={"size-4 text-muted-foreground transition-transform motion-reduce:transition-none " + (open ? "rotate-90" : "")} />{title}
        </button>
      )}
      <div hidden={!shown} className="min-h-0 flex-1">{children}</div>
    </section>
  );
}
