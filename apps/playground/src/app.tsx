import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronsUpDownIcon, LogOutIcon, MenuIcon, PanelRightIcon, SquarePenIcon } from "lucide-react";
import type { AgentInfo, ThreadData } from "@beavory/client";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ConnectionScreen, signOut } from "@/features/agents/connection-screen";
import { ChatScreen } from "@/features/chat/chat-screen";
import { AgentPanel } from "@/features/inspector/agent-panel";
import { RunPanel } from "@/features/inspector/run-panel";
import { ChatList, titleOf } from "@/features/threads/chat-list";
import { useMedia } from "@/hooks/use-media";
import { usePicked, useStore } from "@/hooks/use-store";
import { errorOf, isRunning, type Chat, type ChatStore } from "@/lib/chat-store";
import type { Connection } from "@/lib/connection";
import type { FormValues } from "@/lib/json-form";
import { parseRoute, routePath, type Route } from "@/lib/route";
import logo from "@/logo.svg";

const SIDEBAR_BESIDE = "(min-width: 48rem)";
const PANEL_BESIDE = "(min-width: 80rem)";
type PanelTab = "run" | "agent";
interface Open { agentId: string; chat: Chat; key: number }

export function App({ connection, store }: { connection: Connection; store: ChatStore }) {
  const state = useStore(connection);
  const [route, setRoute] = useState(() => parseRoute(location.pathname));
  const [open, setOpen] = useState<Open | null>(null), [contexts, setContexts] = useState<Readonly<Record<string, FormValues>>>({});
  const agents = "agents" in state ? state.agents : [];
  const agent = agents.find(({ id }) => id === route.agentId) ?? (route.agentId === null ? agents[0] : undefined);

  const enter = (next: Route, chat?: Chat) => {
    const target = agents.find(({ id }) => id === next.agentId);
    const entered = chat ?? (target && store.open(target, next.threadId));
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
  useEffect(() => { if (agent && !open) show({ agentId: agent.id, threadId: route.threadId }, undefined, true); }, [agent, open]);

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
        <Shell connection={connection} store={store} agents={agents} agent={agent} open={open} show={show}
          context={contexts[agent.id] ?? {}} onContext={values => setContexts({ ...contexts, [agent.id]: values })} />
      </div>
    </>
  );
}

interface ShellProps {
  connection: Connection; store: ChatStore; agents: readonly AgentInfo[]; agent: AgentInfo; open: Open;
  show: (route: Route, chat?: Chat, replace?: boolean) => void;
  context: FormValues; onContext: (values: FormValues) => void;
}

function Shell({ connection, store, agents, agent, open: { chat, key }, show, context, onContext }: ShellProps) {
  const state = useStore(connection);
  // Not the whole chat, which changes with every word.
  const threadId = usePicked(chat, view => view.threadId), running = usePicked(chat, view => isRunning(view.state));
  const [chats, setChats] = useState<readonly ThreadData[]>([]), [problem, setProblem] = useState("");
  const [menu, setMenu] = useState(false), [panel, setPanel] = useState(false);
  const [tab, setTab] = useState<PanelTab>("run"), [shown, setShown] = useState<readonly string[]>([]);
  const sidebarBeside = useMedia(SIDEBAR_BESIDE), panelBeside = useMedia(PANEL_BESIDE);
  const stored = agent.links.sessions !== undefined, online = state.status === "ready", locked = state.status === "unauthorized";
  // Both lie above the sign-in.
  useEffect(() => { if (locked) { setMenu(false); setPanel(false); } }, [locked]);

  // A new chat has an address once the server stored it.
  useEffect(() => { if (threadId !== null && parseRoute(location.pathname).threadId !== threadId) show({ agentId: agent.id, threadId }, chat, true); }, [chat, threadId]);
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
  const go = (route: Route, chat?: Chat) => { setMenu(false); show(route, chat); };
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
  const sidebar = (
    <div className="flex h-full min-h-0 flex-col gap-3 p-3">
      <div className="flex items-center gap-2 px-1 font-semibold"><img src={logo} alt="" className="size-6" />Beavory Playground</div>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" className="w-full justify-between" aria-label={"Agent: " + agent.id} />}>
          <span className="truncate">{agent.id}</span><ChevronsUpDownIcon className="text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-96">
          <DropdownMenuRadioGroup value={agent.id} onValueChange={(agentId: string) => go({ agentId, threadId: null })}>
            {agents.map(({ id }) => <DropdownMenuRadioItem key={id} value={id}>{id}</DropdownMenuRadioItem>)}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button className="justify-start" onClick={() => go({ agentId: agent.id, threadId: null }, store.open(agent, null, true))}><SquarePenIcon />New chat</Button>
      <nav aria-label="Chats" className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
        {problem && <p role="alert" className="px-2 py-1 text-sm text-destructive">{problem}</p>}
        <ChatList agentId={agent.id} chats={chats} current={threadId} {...actions} />
      </nav>
      {connection.signedIn && <Button variant="ghost" size="sm" className="justify-start" onClick={signOut}><LogOutIcon />Sign out</Button>}
    </div>
  );
  const inspector = (
    <Tabs value={tab} onValueChange={value => setTab(value as PanelTab)} className="flex h-full min-h-0 flex-col p-3">
      <TabsList><TabsTrigger value="run">Runs</TabsTrigger><TabsTrigger value="agent">Agent</TabsTrigger></TabsList>
      <TabsContent value="run" className="min-h-0 overflow-y-auto"><RunPanel key={key} chat={chat} stored={stored} shown={shown} /></TabsContent>
      <TabsContent value="agent" className="min-h-0 overflow-y-auto"><AgentPanel client={connection.client} agent={agent} /></TabsContent>
    </Tabs>
  );
  const current = chats.find(({ id }) => id === threadId);
  return (
    <div className="flex h-full min-w-0">
      {sidebarBeside ? <aside className="w-64 shrink-0 border-r bg-sidebar">{sidebar}</aside> : <Side side="left" title="Chats" open={menu} onOpen={setMenu}>{sidebar}</Side>}
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b px-3">
          {!sidebarBeside && <Button variant="ghost" size="icon" aria-label="Chats" onClick={() => setMenu(true)}><MenuIcon /></Button>}
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{current ? titleOf(current) : "New chat"}</span>
          <Button variant="ghost" size="icon" aria-label="Details" aria-expanded={panel} onClick={() => setPanel(!panel)}><PanelRightIcon /></Button>
        </header>
        {state.status === "offline" && <p role="alert" className="border-b bg-destructive/10 px-4 py-2 text-sm">{state.message}. Trying again.</p>}
        <ChatScreen key={key} agent={agent} chat={chat} store={store} context={context} onContext={onContext} onSent={() => void latest.current.refresh()}
          onEdited={copy => show({ agentId: agent.id, threadId: copy.get().threadId }, copy)}
          onShowRun={ids => { setShown(ids); setTab("run"); setPanel(true); }} />
      </main>
      {panelBeside ? panel && <aside aria-label="Details" className="w-96 shrink-0 border-l bg-sidebar">{inspector}</aside>
        : <Side side="right" title="Details" open={panel} onOpen={setPanel}>{inspector}</Side>}
    </div>
  );
}

function Side({ side, title, open, onOpen, children }: { side: "left" | "right"; title: string; open: boolean; onOpen: (open: boolean) => void; children: React.ReactNode }) {
  return (
    <Sheet open={open} onOpenChange={onOpen}>
      <SheetContent side={side} className="gap-0 pt-10">
        <SheetHeader className="sr-only"><SheetTitle>{title}</SheetTitle><SheetDescription>{title}</SheetDescription></SheetHeader>
        {children}
      </SheetContent>
    </Sheet>
  );
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return <main className="m-auto flex h-full max-w-sm flex-col items-start justify-center gap-3 p-6 text-sm"><h1 className="text-xl font-semibold wrap-anywhere">{title}</h1>{children}</main>;
}
