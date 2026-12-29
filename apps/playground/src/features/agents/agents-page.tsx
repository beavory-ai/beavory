import { useCallback, useEffect, useRef, useState } from "react";
import { ListTreeIcon, Maximize2Icon, MessagesSquareIcon, Minimize2Icon, PlusIcon, SlidersHorizontalIcon, type LucideIcon } from "lucide-react";
import type { AgentInfo, ThreadData } from "@beavory/client";
import { Bar } from "@/components/bar";
import { Side } from "@/components/side";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ChatScreen } from "@/features/chat/chat-screen";
import { AgentPanel, type Settings } from "@/features/inspector/agent-panel";
import { RunPanel } from "@/features/inspector/run-panel";
import { ChatList, titleOf } from "@/features/threads/chat-list";
import { useMedia } from "@/hooks/use-media";
import { usePicked, useStore } from "@/hooks/use-store";
import { errorOf, isRunning, type Chat, type ChatStore, type SendOptions } from "@/lib/chat-store";
import type { Connection } from "@/lib/connection";
import { describeForm, readForm } from "@/lib/json-form";
import { routePath, type Route } from "@/lib/route";

/** Below these widths a column would leave no room for the run, so it lies above it. */
const DETAILS_BESIDE = "(min-width: 64rem)";
const CHATS_BESIDE = "(min-width: 80rem)";
type DetailsTab = "trace" | "config";
export interface Open { agentId: string; chat: Chat; key: number }

interface Props {
  connection: Connection; store: ChatStore; agents: readonly AgentInfo[]; agent: AgentInfo; open: Open;
  /** Whether it is the page to see: under another one it keeps the chat and its draft. */
  active: boolean;
  show: (route: Route, chat?: Chat, replace?: boolean) => void;
  settings: Settings; onSettings: (settings: Partial<Settings>) => void;
}

/** Runs one agent, with its chats and its details beside it. */
export function AgentsPage({ connection, store, agents, agent, open: { chat, key }, active, show, settings, onSettings }: Props) {
  const state = useStore(connection);
  // Not the whole chat, which changes with every word.
  const threadId = usePicked(chat, view => view.threadId), running = usePicked(chat, view => isRunning(view.state));
  const [chats, setChats] = useState<readonly ThreadData[]>([]), [problem, setProblem] = useState("");
  // Both columns start closed: first there is only the agent to run.
  const [chatsOpen, setChatsOpen] = useState(false), [detailsOpen, setDetailsOpen] = useState(false), [tab, setTab] = useState<DetailsTab>("trace");
  const [shown, setShown] = useState<readonly string[]>([]);
  const chatsBeside = useMedia(CHATS_BESIDE), detailsBeside = useMedia(DETAILS_BESIDE);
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
    if (!chatsBeside) setChatsOpen(false);
    if (!detailsBeside) setDetailsOpen(false);
    show(route, chat);
  };
  const openDetails = (next: DetailsTab) => { setTab(next); setDetailsOpen(true); };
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
      openDetails("config");
      throw error;
    }
  };
  const current = chats.find(({ id }) => id === threadId), panels = chatsOpen || detailsOpen;
  const chatColumn = (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      <Button variant="outline" size="sm" className="justify-start" onClick={() => go(at(null), store.open(agent, null, true))}><PlusIcon />New chat</Button>
      {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
      {!stored ? <p className="text-sm text-muted-foreground">This agent does not store its chats.</p> : chats.length === 0 && !problem && <p className="text-sm text-muted-foreground">No chats yet.</p>}
      <nav aria-label="Chats" className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1"><ChatList agentId={agent.id} chats={chats} current={threadId} {...actions} /></nav>
    </div>
  );
  const details = (
    <Tabs value={tab} onValueChange={value => setTab(value as DetailsTab)} className="h-full min-h-0 gap-0">
      <div className="flex h-11 shrink-0 items-center border-b px-3"><TabsList><TabsTrigger value="trace" className="px-3">Trace</TabsTrigger><TabsTrigger value="config" className="px-3">Configuration</TabsTrigger></TabsList></div>
      <TabsContent value="trace" className="min-h-0 overflow-y-auto p-3"><RunPanel key={key} chat={chat} agentId={agent.id} stored={stored} shown={shown} /></TabsContent>
      <TabsContent value="config" className="min-h-0 overflow-y-auto p-3">
        <AgentPanel client={connection.client} store={store} agents={agents} agent={agent} onAgent={agentId => go({ page: "agents", agentId, threadId: null })} settings={settings} onSettings={onSettings} />
      </TabsContent>
    </Tabs>
  );
  const detailsButton = (id: DetailsTab, title: string, Icon: LucideIcon) => {
    const pressed = detailsOpen && tab === id;
    return <Toggle title={title} icon={Icon} pressed={pressed} onClick={() => pressed ? setDetailsOpen(false) : openDetails(id)} />;
  };
  return (
    <>
      <div className="flex min-h-0 min-w-0 flex-1" hidden={!active}>
        {chatsBeside && chatsOpen && <aside aria-label="Chat list" className="w-64 shrink-0 border-r">{chatColumn}</aside>}
        <main className="flex min-w-0 flex-1 flex-col">
          <Bar title={current ? titleOf(current) : agent.id}>
            <Toggle title="Chats" icon={MessagesSquareIcon} pressed={chatsOpen} onClick={() => setChatsOpen(!chatsOpen)} />
            {detailsButton("trace", "Trace", ListTreeIcon)}
            {detailsButton("config", "Configuration", SlidersHorizontalIcon)}
            {chatsBeside && (
              <Button variant="ghost" size="icon-sm" aria-label={panels ? "Hide the side columns" : "Show the side columns"} onClick={() => { setChatsOpen(!panels); setDetailsOpen(!panels); }}>
                {panels ? <Maximize2Icon /> : <Minimize2Icon />}
              </Button>
            )}
          </Bar>
          <ChatScreen key={key} agent={agent} chat={chat} store={store} options={options} settings={settings} onSettings={onSettings} onSent={() => void latest.current.refresh()}
            onEdited={copy => show(at(copy.get().threadId), copy)}
            onShowRun={ids => { setShown(ids); openDetails("trace"); }} />
        </main>
        {detailsBeside && detailsOpen && <aside aria-label="Details" className="w-96 shrink-0 border-l xl:w-md">{details}</aside>}
      </div>
      {/* Sheets lie above everything, the sign-in too; one at a time. */}
      {!detailsBeside && <Side side="right" title="Details" open={detailsOpen && !locked && active} onOpen={setDetailsOpen}>{details}</Side>}
      {!chatsBeside && <Side side="left" title="Chats" open={chatsOpen && !locked && active && (detailsBeside || !detailsOpen)} onOpen={setChatsOpen}>{chatColumn}</Side>}
    </>
  );
}

function Toggle({ title, icon: Icon, pressed, onClick }: { title: string; icon: LucideIcon; pressed: boolean; onClick: () => void }) {
  return <Button variant={pressed ? "secondary" : "ghost"} size="sm" aria-label={title} aria-expanded={pressed} onClick={onClick}><Icon /><span className="max-md:hidden">{title}</span></Button>;
}
