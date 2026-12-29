import { useCallback, useEffect, useRef, useState } from "react";
import { HistoryIcon, ListTreeIcon, LogOutIcon, PlayIcon, PlusIcon, SlidersHorizontalIcon, WrenchIcon } from "lucide-react";
import type { AgentInfo, ThreadData } from "@beavory/client";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarHeader, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger, useSidebar,
} from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConnectionScreen, signOut } from "@/features/agents/connection-screen";
import { ChatScreen } from "@/features/chat/chat-screen";
import { AgentPanel, ToolsPage, type Settings } from "@/features/inspector/agent-panel";
import { RunPanel } from "@/features/inspector/run-panel";
import { ChatList, titleOf } from "@/features/threads/chat-list";
import { useMedia } from "@/hooks/use-media";
import { usePicked, useStore } from "@/hooks/use-store";
import { errorOf, isRunning, type Chat, type ChatStore, type SendOptions } from "@/lib/chat-store";
import type { Connection } from "@/lib/connection";
import { describeForm, readForm } from "@/lib/json-form";
import { parseRoute, routePath, type Route } from "@/lib/route";
import { cn } from "@/lib/utils";
import logo from "@/logo.svg";

const TRACE_BESIDE = "(min-width: 64rem)";
const CONFIG_BESIDE = "(min-width: 80rem)";
const MENU_WIDTH = { "--sidebar-width": "12rem" } as React.CSSProperties;
const PAGES = [["Playground", PlayIcon, undefined], ["Tools", WrenchIcon, "tools"]] as const;
const OWN_SETTINGS: Settings = { context: {}, model: null };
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
          settings={settings[agent.id] ?? OWN_SETTINGS} onSettings={values => setSettings({ ...settings, [agent.id]: values })} />
      </div>
    </>
  );
}

interface ShellProps {
  connection: Connection; store: ChatStore; agents: readonly AgentInfo[]; agent: AgentInfo; open: Open; page: Route["page"];
  show: (route: Route, chat?: Chat, replace?: boolean) => void;
  settings: Settings; onSettings: (settings: Settings) => void;
}

function Shell({ connection, store, agents, agent, open: { chat, key }, page, show, settings, onSettings }: ShellProps) {
  const state = useStore(connection);
  // Not the whole chat, which changes with every word.
  const threadId = usePicked(chat, view => view.threadId), running = usePicked(chat, view => isRunning(view.state));
  const [chats, setChats] = useState<readonly ThreadData[]>([]), [problem, setProblem] = useState("");
  const [sheet, setSheet] = useState<"history" | "config" | "trace" | null>(null), [shown, setShown] = useState<readonly string[]>([]);
  const configBeside = useMedia(CONFIG_BESIDE), traceBeside = useMedia(TRACE_BESIDE);
  const stored = agent.links.sessions !== undefined, online = state.status === "ready", locked = state.status === "unauthorized";
  // It lies above the sign-in.
  useEffect(() => { if (locked) setSheet(null); }, [locked]);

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
  const go = (route: Route, chat?: Chat) => { setSheet(null); show(route, chat); };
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
        ...(context === undefined ? {} : { context: context as SendOptions["context"] }),
      };
    } catch (error) {
      if (!configBeside) setSheet("config");
      throw error;
    }
  };
  const config = (
    <AgentPanel client={connection.client} store={store} agents={agents} agent={agent} onAgent={agentId => go({ agentId, threadId: null })} settings={settings} onSettings={onSettings} />
  );
  const trace = <RunPanel key={key} chat={chat} stored={stored} shown={shown} />;
  const current = chats.find(({ id }) => id === threadId);
  const close = (open: boolean) => { if (!open) setSheet(null); };
  return (
    <TooltipProvider>
      <SidebarProvider style={MENU_WIDTH} className="h-full min-h-0">
        <Menu page={page} locked={locked} signedIn={connection.signedIn} onPage={next => go({ agentId: agent.id, threadId, page: next }, chat)} />
        <div className="flex min-w-0 flex-1 flex-col">
          {state.status === "offline" && <p role="alert" className="border-b bg-destructive/10 px-4 py-2 text-sm">{state.message}. Trying again.</p>}
          {page === "tools" && (
            <main className="flex min-h-0 flex-1 flex-col">
              <Bar title="Tools" menu />
              <div className="min-h-0 flex-1 overflow-y-auto"><ToolsPage client={connection.client} agents={agents} /></div>
            </main>
          )}
          <div className="flex min-h-0 min-w-0 flex-1" hidden={page !== undefined}>
            {configBeside && <Panel title="Configuration" menu className="w-72 border-r">{config}</Panel>}
            <main className="flex min-w-0 flex-1 flex-col">
              <Bar title={current ? titleOf(current) : "New chat"} menu={!configBeside}>
                <Button variant="ghost" size="sm" aria-label="New chat" onClick={() => go({ agentId: agent.id, threadId: null }, store.open(agent, null, true))}><PlusIcon /><span className="max-sm:hidden">New chat</span></Button>
                {stored && <Button variant="ghost" size="sm" aria-label="History" onClick={() => setSheet("history")}><HistoryIcon /><span className="max-sm:hidden">History</span></Button>}
                {!configBeside && <Button variant="ghost" size="icon-sm" aria-label="Configuration" onClick={() => setSheet("config")}><SlidersHorizontalIcon /></Button>}
                {!traceBeside && <Button variant="ghost" size="icon-sm" aria-label="Trace" onClick={() => setSheet("trace")}><ListTreeIcon /></Button>}
              </Bar>
              <ChatScreen key={key} agent={agent} chat={chat} store={store} options={options} onSent={() => void latest.current.refresh()}
                onEdited={copy => show({ agentId: agent.id, threadId: copy.get().threadId }, copy)}
                onShowRun={ids => { setShown(ids); if (!traceBeside) setSheet("trace"); }} />
            </main>
            {traceBeside && <Panel title="Trace" className="w-80 border-l xl:w-96">{trace}</Panel>}
          </div>
        </div>
        <Side title="History" open={sheet === "history"} onOpen={close}>
          {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
          {chats.length === 0 && !problem && <p className="text-sm text-muted-foreground">No chats yet.</p>}
          <nav aria-label="Chats"><ChatList agentId={agent.id} chats={chats} current={threadId} {...actions} /></nav>
        </Side>
        {!configBeside && <Side title="Configuration" open={sheet === "config"} onOpen={close}>{config}</Side>}
        {!traceBeside && <Side title="Trace" open={sheet === "trace"} onOpen={close}>{trace}</Side>}
      </SidebarProvider>
    </TooltipProvider>
  );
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

/** `menu`: the column is the first beside the menu, so it has its button. */
function Bar({ title, menu, children }: { title: string; menu?: boolean; children?: React.ReactNode }) {
  return (
    <header className="flex h-11 shrink-0 items-center gap-1 border-b px-3">
      {menu && <SidebarTrigger className="-ml-1.5 text-muted-foreground" />}
      <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h2>
      {children}
    </header>
  );
}
function Panel({ title, menu, className, children }: { title: string; menu?: boolean; className: string; children: React.ReactNode }) {
  return <aside aria-label={title} className={cn("flex shrink-0 flex-col", className)}><Bar title={title} menu={menu} /><div className="min-h-0 flex-1 overflow-y-auto p-3">{children}</div></aside>;
}

function Side({ title, open, onOpen, children }: { title: string; open: boolean; onOpen: (open: boolean) => void; children: React.ReactNode }) {
  return (
    <Sheet open={open} onOpenChange={onOpen}>
      <SheetContent side="right" className="gap-0">
        <SheetHeader><SheetTitle>{title}</SheetTitle><SheetDescription className="sr-only">{title}</SheetDescription></SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">{children}</div>
      </SheetContent>
    </Sheet>
  );
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return <main className="m-auto flex h-full max-w-sm flex-col items-start justify-center gap-3 p-6 text-sm"><h1 className="text-xl font-semibold wrap-anywhere">{title}</h1>{children}</main>;
}
