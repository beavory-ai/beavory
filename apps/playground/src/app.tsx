import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIcon, CircleCheckBigIcon, ListTreeIcon, LogOutIcon, Maximize2Icon, MessagesSquareIcon, Minimize2Icon, PlayIcon, PlusIcon, SlidersHorizontalIcon, WrenchIcon, type LucideIcon } from "lucide-react";
import type { AgentInfo, ThreadData } from "@beavory/client";
import { Side } from "@/components/side";
import { Button } from "@/components/ui/button";
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarHeader, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger, useSidebar,
} from "@/components/ui/sidebar";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConnectionScreen, signOut } from "@/features/agents/connection-screen";
import { ChatScreen } from "@/features/chat/chat-screen";
import { AgentPanel, type Settings } from "@/features/inspector/agent-panel";
import { RunPanel } from "@/features/inspector/run-panel";
import { ApprovalsPage } from "@/features/system/approvals-page";
import { TracesPage } from "@/features/system/traces-page";
import { ChatList, titleOf } from "@/features/threads/chat-list";
import { ToolsPage } from "@/features/tools/tool-table";
import { useMedia } from "@/hooks/use-media";
import { usePicked, useStore } from "@/hooks/use-store";
import { errorOf, isRunning, type Chat, type ChatStore, type SendOptions } from "@/lib/chat-store";
import type { Connection } from "@/lib/connection";
import { describeForm, readForm } from "@/lib/json-form";
import { parseRoute, routePath, type Route } from "@/lib/route";
import logo from "@/logo.svg";

/** Below these widths a column would leave no room for the run, so it lies above it. */
const DETAILS_BESIDE = "(min-width: 64rem)";
const CHATS_BESIDE = "(min-width: 80rem)";
type DetailsTab = "trace" | "config";
const MENU_WIDTH = { "--sidebar-width": "12rem" } as React.CSSProperties;
const PAGES = [["Playground", PlayIcon, undefined], ["Traces", ActivityIcon, "traces"], ["Approvals", CircleCheckBigIcon, "approvals"], ["Tools", WrenchIcon, "tools"]] as const;
const OWN_SETTINGS: Settings = { context: {}, model: null, effort: null };
interface Open { agentId: string; chat: Chat; key: number }

export function App({ connection, store }: { connection: Connection; store: ChatStore }) {
  const state = useStore(connection);
  const [route, setRoute] = useState(() => parseRoute(location.pathname));
  const [open, setOpen] = useState<Open | null>(null), [settings, setSettings] = useState<Readonly<Record<string, Settings>>>({});
  const agents = "agents" in state ? state.agents : [];
  const agent = agents.find(({ id }) => id === route.agentId) ?? (route.agentId === null ? agents[0] : undefined);

  const enter = (next: Route, chat?: Chat) => {
    // Another page keeps the chat and its draft below it.
    if (next.page && open) { setRoute({ ...next, agentId: open.agentId }); return; }
    const target = agents.find(({ id }) => id === next.agentId);
    // Back from another page: a chat the server has not stored yet has no address to find it by.
    const below = route.page && open?.agentId === next.agentId && open.chat.get().threadId === next.threadId ? open.chat : undefined;
    const entered = chat ?? below ?? (target && store.open(target, next.threadId));
    setRoute(next);
    setOpen(current => !entered ? null : current?.chat === entered ? current : { agentId: next.agentId!, chat: entered, key: (current?.key ?? 0) + 1 });
  };
  const show = (next: Route, chat?: Chat, replace = false) => {
    history[replace ? "replaceState" : "pushState"](null, "", routePath(next));
    enter(next, chat);
  };
  useEffect(() => {
    const back = () => enter(parseRoute(location.pathname));
    addEventListener("popstate", back);
    return () => removeEventListener("popstate", back);
  });
  // The address the page was loaded with, once the server told its agents.
  useEffect(() => { if (agent && !open) show({ ...route, agentId: agent.id }, undefined, true); }, [agent, open]);

  const locked = state.status === "unauthorized";
  if (state.status !== "ready" && (!agents.length || (locked && !open))) return <ConnectionScreen connection={connection} state={state} />;
  if (!agent) return (
    <Notice title={agents.length ? `No agent ${route.agentId}` : "This server has no agents"}>
      {agents.length ? <Button onClick={() => show({ agentId: agents[0]!.id, threadId: null })}>Open {agents[0]!.id}</Button> : <p>Register one with <code>agents</code> or <code>controllers</code>, then restart the server.</p>}
    </Notice>
  );
  if (!open || open.agentId !== agent.id) return null;
  return (
    <>
      {locked && <ConnectionScreen connection={connection} state={state} />}
      {/* Still there while the user signs in again, with what they were writing. */}
      <div className="h-full" hidden={locked}>
        <Shell connection={connection} store={store} agents={agents} agent={agent} open={open} page={route.page} show={show}
          settings={settings[agent.id] ?? OWN_SETTINGS} onSettings={values => setSettings(now => ({ ...now, [agent.id]: { ...(now[agent.id] ?? OWN_SETTINGS), ...values } }))} />
      </div>
    </>
  );
}

interface ShellProps {
  connection: Connection; store: ChatStore; agents: readonly AgentInfo[]; agent: AgentInfo; open: Open; page: Route["page"];
  show: (route: Route, chat?: Chat, replace?: boolean) => void;
  settings: Settings; onSettings: (settings: Partial<Settings>) => void;
}

function Shell({ connection, store, agents, agent, open: { chat, key }, page, show, settings, onSettings }: ShellProps) {
  const state = useStore(connection);
  // Not the whole chat, which changes with every word.
  const threadId = usePicked(chat, view => view.threadId), running = usePicked(chat, view => isRunning(view.state));
  const [chats, setChats] = useState<readonly ThreadData[]>([]), [problem, setProblem] = useState("");
  // Both columns start closed: first there is only the agent to run.
  const [chatsOpen, setChatsOpen] = useState(false), [detailsOpen, setDetailsOpen] = useState(false), [tab, setTab] = useState<DetailsTab>("trace");
  const [shown, setShown] = useState<readonly string[]>([]);
  const chatsBeside = useMedia(CHATS_BESIDE), detailsBeside = useMedia(DETAILS_BESIDE);
  const stored = agent.links.sessions !== undefined, online = state.status === "ready", locked = state.status === "unauthorized";

  // A new chat has an address once the server stored it.
  useEffect(() => { if (!page && threadId !== null && parseRoute(location.pathname).threadId !== threadId) show({ agentId: agent.id, threadId }, chat, true); }, [chat, threadId, page]);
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
    open: id => go({ agentId: agent.id, threadId: id }),
    rename: async (id, title) => { await change(store.rename(agent, id, title)); },
    remove: async id => { if (await change(store.remove(agent, id)) && id === chat.get().threadId) show({ agentId: agent.id, threadId: null }); },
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
      <Button variant="outline" size="sm" className="justify-start" onClick={() => go({ agentId: agent.id, threadId: null }, store.open(agent, null, true))}><PlusIcon />New chat</Button>
      {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
      {!stored ? <p className="text-sm text-muted-foreground">This agent does not store its chats.</p> : chats.length === 0 && !problem && <p className="text-sm text-muted-foreground">No chats yet.</p>}
      <nav aria-label="Chats" className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1"><ChatList agentId={agent.id} chats={chats} current={threadId} {...actions} /></nav>
    </div>
  );
  const details = (
    <Tabs value={tab} onValueChange={value => setTab(value as DetailsTab)} className="h-full min-h-0 gap-0">
      <div className="flex h-11 shrink-0 items-center border-b px-3"><TabsList><TabsTrigger value="trace" className="px-3">Trace</TabsTrigger><TabsTrigger value="config" className="px-3">Configuration</TabsTrigger></TabsList></div>
      <TabsContent value="trace" className="min-h-0 overflow-y-auto p-3"><RunPanel key={key} chat={chat} stored={stored} shown={shown} /></TabsContent>
      <TabsContent value="config" className="min-h-0 overflow-y-auto p-3">
        <AgentPanel client={connection.client} agents={agents} agent={agent} onAgent={agentId => go({ agentId, threadId: null })} settings={settings} onSettings={onSettings} />
      </TabsContent>
    </Tabs>
  );
  const detailsButton = (id: DetailsTab, title: string, Icon: LucideIcon) => {
    const pressed = detailsOpen && tab === id;
    return <Toggle title={title} icon={Icon} pressed={pressed} onClick={() => pressed ? setDetailsOpen(false) : openDetails(id)} />;
  };
  return (
    <TooltipProvider>
      <SidebarProvider style={MENU_WIDTH} className="h-full min-h-0">
        <Menu page={page} locked={locked} signedIn={connection.signedIn} onPage={next => go({ agentId: agent.id, threadId, page: next }, chat)} />
        <div className="flex min-w-0 flex-1 flex-col">
          {state.status === "offline" && <p role="alert" className="border-b bg-destructive/10 px-4 py-2 text-sm">{state.message}. Trying again.</p>}
          {page && (
            <main className="flex min-h-0 flex-1 flex-col">
              <Bar title={PAGES.find(([, , id]) => id === page)![0]} />
              {page === "tools" ? <div className="min-h-0 flex-1 overflow-y-auto"><ToolsPage client={connection.client} agents={agents} /></div>
                : page === "traces" ? <TracesPage client={connection.client} store={store} agents={agents} locked={locked} onChat={(agentId, id) => go({ agentId, threadId: id })} />
                  : <ApprovalsPage client={connection.client} store={store} agents={agents} locked={locked} />}
            </main>
          )}
          <div className="flex min-h-0 min-w-0 flex-1" hidden={page !== undefined}>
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
                onEdited={copy => show({ agentId: agent.id, threadId: copy.get().threadId }, copy)}
                onShowRun={ids => { setShown(ids); openDetails("trace"); }} />
            </main>
            {detailsBeside && detailsOpen && <aside aria-label="Details" className="w-96 shrink-0 border-l xl:w-md">{details}</aside>}
          </div>
        </div>
        {/* Sheets lie above everything, the sign-in too; one at a time. */}
        {!detailsBeside && <Side side="right" title="Details" open={detailsOpen && !locked && !page} onOpen={setDetailsOpen}>{details}</Side>}
        {!chatsBeside && <Side side="left" title="Chats" open={chatsOpen && !locked && !page && (detailsBeside || !detailsOpen)} onOpen={setChatsOpen}>{chatColumn}</Side>}
      </SidebarProvider>
    </TooltipProvider>
  );
}

function Toggle({ title, icon: Icon, pressed, onClick }: { title: string; icon: LucideIcon; pressed: boolean; onClick: () => void }) {
  return <Button variant={pressed ? "secondary" : "ghost"} size="sm" aria-label={title} aria-expanded={pressed} onClick={onClick}><Icon /><span className="max-md:hidden">{title}</span></Button>;
}

/** The pages of the playground. */
function Menu({ page, locked, signedIn, onPage }: { page: Route["page"]; locked: boolean; signedIn: boolean; onPage: (page: Route["page"]) => void }) {
  const { setOpenMobile } = useSidebar();
  useEffect(() => { if (locked) setOpenMobile(false); }, [locked, setOpenMobile]);
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader><div className="flex h-7 items-center gap-2 overflow-hidden px-1 text-sm font-medium"><img src={logo} alt="" className="size-5 shrink-0" /><span className="group-data-[collapsible=icon]:hidden">Beavory</span></div></SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarMenu>
            {PAGES.map(([title, Icon, id]) => (
              <SidebarMenuItem key={title}>
                <SidebarMenuButton tooltip={title} isActive={page === id} aria-current={page === id ? "page" : undefined} onClick={() => { setOpenMobile(false); onPage(id); }}><Icon /><span>{title}</span></SidebarMenuButton>
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>
      {signedIn && <SidebarFooter><SidebarMenu><SidebarMenuItem><SidebarMenuButton tooltip="Sign out" onClick={signOut}><LogOutIcon /><span>Sign out</span></SidebarMenuButton></SidebarMenuItem></SidebarMenu></SidebarFooter>}
    </Sidebar>
  );
}

function Bar({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <header className="flex h-11 shrink-0 items-center gap-1 border-b px-3">
      <SidebarTrigger className="-ml-1.5 text-muted-foreground" />
      <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h2>
      {children}
    </header>
  );
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return <main className="m-auto flex h-full max-w-sm flex-col items-start justify-center gap-3 p-6 text-sm"><h1 className="text-xl font-semibold wrap-anywhere">{title}</h1>{children}</main>;
}
