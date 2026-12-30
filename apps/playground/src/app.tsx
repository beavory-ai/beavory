import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIcon, BellIcon, BotIcon, DatabaseIcon, FlaskConicalIcon, GaugeIcon, LayoutDashboardIcon, LogOutIcon, PlugIcon, ScaleIcon, SettingsIcon, WorkflowIcon, WrenchIcon } from "lucide-react";
import { AlertsContext, Bar } from "@/components/bar";
import { Button } from "@/components/ui/button";
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupLabel, SidebarHeader, SidebarMenu, SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem, SidebarProvider, useSidebar } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AgentsPage, type Open } from "@/features/agents/agents-page";
import { ConnectionScreen, signOut } from "@/features/agents/connection-screen";
import { DashboardPage } from "@/features/dashboard/dashboard-page";
import { DatasetsPage } from "@/features/evals/datasets-page";
import { ExperimentsPage } from "@/features/evals/experiments-page";
import { LeaveGuard, Leaving, useLeave } from "@/features/evals/parts";
import { MonitorPage } from "@/features/evals/monitor-page";
import { ScorersPage } from "@/features/evals/scorers-page";
import { GraphsPage } from "@/features/graphs/graphs-page";
import type { Settings } from "@/features/inspector/agent-panel";
import { PluginsPage } from "@/features/plugins/plugins-page";
import { SettingsPage } from "@/features/settings/settings-page";
import { Alerts, type AlertCount } from "@/features/system/alerts";
import { TracesPage } from "@/features/system/traces-page";
import { ToolsPage } from "@/features/tools/tool-table";
import { useStore } from "@/hooks/use-store";
import type { Chat, ChatStore } from "@/lib/chat-store";
import type { Connection } from "@/lib/connection";
import { parseRoute, routePath, type PageId, type Route } from "@/lib/route";
import logo from "@/logo.svg";

const MENU_WIDTH = { "--sidebar-width": "12rem" } as React.CSSProperties;
const PAGES = [
  ["Dashboard", LayoutDashboardIcon, { page: "dashboard" }],
  ["Agents", BotIcon, { page: "agents", agentId: null, threadId: null }],
  ["Graphs", WorkflowIcon, { page: "graphs", graphId: null, runId: null }],
  ["Traces", ActivityIcon, { page: "traces" }],
  ["Datasets", DatabaseIcon, { page: "datasets", datasetId: null }],
  ["Experiments", FlaskConicalIcon, { page: "experiments", datasetId: null, agentId: null, experimentId: null, baselineId: null }],
  ["Scorers", ScaleIcon, { page: "scorers" }],
  ["Monitor", GaugeIcon, { page: "monitor" }],
  ["Tools", WrenchIcon, { page: "tools" }],
  ["Plugins", PlugIcon, { page: "plugins" }],
  ["Settings", SettingsIcon, { page: "settings" }],
] as const satisfies readonly (readonly [string, unknown, Route])[];
/** The groups of the menu, by name; Settings lie at its foot. */
const MENU: readonly (readonly [name: string, pages: readonly PageId[]])[] = [["", ["dashboard", "agents", "graphs", "traces"]], ["Evals", ["datasets", "experiments", "scorers", "monitor"]], ["", ["tools", "plugins"]]];
const OWN_SETTINGS: Settings = { context: {}, model: null, effort: null };
const address = () => parseRoute(location.pathname + location.search);

export const App = (props: { connection: Connection; store: ChatStore }) => <LeaveGuard><Playground {...props} /></LeaveGuard>;

function Playground({ connection, store }: { connection: Connection; store: ChatStore }) {
  const state = useStore(connection), { client } = connection;
  const [route, setRoute] = useState(address);
  const [open, setOpen] = useState<Open | null>(null), [settings, setSettings] = useState<Readonly<Record<string, Settings>>>({});
  const [waiting, setWaiting] = useState<AlertCount>({ count: 0, more: false, failed: false }), [alertsOpen, setAlertsOpen] = useState(false);
  const { unsaved, leave } = useContext(Leaving), alerts = useMemo(() => {
    const { count, more, failed } = waiting, text = count ? count + (more ? "+" : "") : failed ? "!" : "";
    return { text, label: count ? `Alerts, ${text} to look at` : failed ? "Alerts, not all could be read" : "Alerts", open: () => setAlertsOpen(true) };
  }, [waiting]);
  const connected = useRef(false);
  if (state.status === "ready") connected.current = true;
  const agents = "agents" in state ? state.agents : [], ready = connected.current && "agents" in state;

  /** The Agents page without an agent is the chat that is open, or the first agent. */
  const resolve = (next: Route): Route => next.page !== "agents" || next.agentId !== null ? next
    : open ? { page: "agents", agentId: open.agentId, threadId: open.chat.get().threadId } : { ...next, agentId: agents[0]?.id ?? null };
  const enter = (next: Route, chat?: Chat) => {
    setRoute(next);
    // Another page keeps the chat and its draft below it.
    if (next.page !== "agents") return;
    const { agentId, threadId } = next, target = agents.find(({ id }) => id === agentId);
    // Back from another page: a chat the server has not stored yet has no address to find it by.
    const below = route.page !== "agents" && open?.agentId === agentId && open.chat.get().threadId === threadId ? open.chat : undefined;
    const entered = chat ?? below ?? (target && store.open(target, threadId));
    setOpen(current => !entered ? null : current?.chat === entered ? current : { agentId: agentId!, chat: entered, key: (current?.key ?? 0) + 1 });
  };
  const show = (next: Route, chat?: Chat, replace = false) => {
    const to = resolve(next), path = routePath(to);
    history[replace || path === location.pathname + location.search ? "replaceState" : "pushState"](null, "", path);
    enter(to, chat);
  };
  useEffect(() => {
    const back = () => {
      const to = resolve(address());
      if (!unsaved.current) return enter(to);
      // The browser has left already: back to the form, which asks first.
      history.pushState(null, "", routePath(route));
      leave(() => show(to));
    };
    addEventListener("popstate", back);
    return () => removeEventListener("popstate", back);
  });
  // The address the page was loaded with, once the server told its agents.
  const missing = route.page === "agents" && !open && agents.some(({ id }) => route.agentId === null || id === route.agentId);
  useEffect(() => { if (ready && missing) show(route, undefined, true); }, [ready, missing]);

  if (state.status !== "ready" && !ready) return <ConnectionScreen connection={connection} state={state} />;
  const locked = state.status === "unauthorized", { page } = route, openAgent = open && agents.find(({ id }) => id === open.agentId);
  return (
    <>
      {locked && <ConnectionScreen connection={connection} state={state} />}
      {/* Still there while the user signs in again, with what they were writing. */}
      <div className="h-full" hidden={locked}>
        <AlertsContext value={alerts}><TooltipProvider>
          <SidebarProvider style={MENU_WIDTH} className="h-full min-h-0">
            <Menu page={page} locked={locked} signedIn={connection.signedIn} show={show} />
            <div className="flex min-w-0 flex-1 flex-col">
              {state.status === "offline" && <p role="alert" className="border-b bg-destructive/10 px-4 py-2 text-sm">{state.message}. Trying again.</p>}
              <p role="status" className="sr-only">{alerts.text && alerts.label}</p>
              <Alerts client={client} store={store} agents={agents} locked={locked} open={alertsOpen} onOpen={setAlertsOpen} onCount={setWaiting} show={show} />
              {(page !== "agents" || !openAgent) && (
                <main className="flex min-h-0 flex-1 flex-col">
                  <Bar title={PAGES.find(([, , { page: id }]) => id === page)![0]} />
                  {page === "dashboard" ? <DashboardPage client={client} agents={agents} show={show} />
                    : page === "graphs" ? <GraphsPage client={client} graphId={route.graphId} runId={route.runId} locked={locked} show={show} />
                      : page === "traces" ? <TracesPage key={routePath(route)} client={client} store={store} agents={agents} locked={locked} filter={route.filter} show={show} />
                        : page === "datasets" ? <DatasetsPage client={client} agents={agents} datasetId={route.datasetId} locked={locked} show={show} />
                          : page === "experiments" ? <ExperimentsPage client={client} store={store} agents={agents} route={route} locked={locked} show={show} />
                            : page === "scorers" ? <ScorersPage client={client} show={show} />
                              : page === "monitor" ? <MonitorPage client={client} agents={agents} filter={route.filter} locked={locked} show={show} />
                                : page === "tools" ? <div className="min-h-0 flex-1 overflow-y-auto"><ToolsPage client={client} store={store} agents={agents} /></div>
                                  : page === "plugins" ? <div className="min-h-0 flex-1 overflow-y-auto"><PluginsPage client={client} store={store} agents={agents} /></div>
                                    : page === "settings" ? <SettingsPage connection={connection} />
                                      : page === "agents" && !missing && <NoAgent id={route.agentId} first={agents[0]?.id} show={show} />}
                </main>
              )}
              {openAgent && <AgentsPage connection={connection} store={store} agents={agents} agent={openAgent} open={open} active={page === "agents"} show={show}
                settings={settings[openAgent.id] ?? OWN_SETTINGS} onSettings={values => setSettings(now => ({ ...now, [openAgent.id]: { ...(now[openAgent.id] ?? OWN_SETTINGS), ...values } }))} />}
            </div>
          </SidebarProvider>
        </TooltipProvider></AlertsContext>
      </div>
    </>
  );
}

/** The pages of the playground. */
function Menu({ page, locked, signedIn, show }: { page: PageId; locked: boolean; signedIn: boolean; show: (route: Route) => void }) {
  const { setOpenMobile } = useSidebar(), alerts = useContext(AlertsContext), leave = useLeave();
  useEffect(() => { if (locked) setOpenMobile(false); }, [locked, setOpenMobile]);
  const item = ([title, Icon, route]: (typeof PAGES)[number]) => (
    <SidebarMenuItem key={title}>
      <SidebarMenuButton tooltip={title} isActive={page === route.page} aria-current={page === route.page ? "page" : undefined} onClick={() => { setOpenMobile(false); leave(() => show(route)); }}><Icon /><span>{title}</span></SidebarMenuButton>
    </SidebarMenuItem>
  );
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader><div className="flex h-7 items-center gap-2 overflow-hidden px-1 text-sm font-medium"><img src={logo} alt="" className="size-5 shrink-0" /><span className="group-data-[collapsible=icon]:hidden">Beavory</span></div></SidebarHeader>
      <SidebarContent>
        <SidebarGroup className="pb-0">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton tooltip="Alerts" aria-label={alerts.label} onClick={() => { setOpenMobile(false); alerts.open(); }}><BellIcon /><span>Alerts</span></SidebarMenuButton>
              {alerts.text && <SidebarMenuBadge aria-hidden className="bg-primary text-primary-foreground peer-hover/menu-button:text-primary-foreground">{alerts.text}</SidebarMenuBadge>}
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
        {MENU.map(([name, ids]) => (
          <SidebarGroup key={ids[0]} role={name ? "group" : undefined} aria-label={name || undefined}>
            {name && <SidebarGroupLabel>{name}</SidebarGroupLabel>}
            <SidebarMenu>{PAGES.filter(([, , { page }]) => ids.includes(page)).map(item)}</SidebarMenu>
          </SidebarGroup>
        ))}
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          {PAGES.filter(([, , { page }]) => page === "settings").map(item)}
          {signedIn && <SidebarMenuItem><SidebarMenuButton tooltip="Sign out" onClick={signOut}><LogOutIcon /><span>Sign out</span></SidebarMenuButton></SidebarMenuItem>}
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}

function NoAgent({ id, first, show }: { id: string | null; first: string | undefined; show: (route: Route) => void }) {
  return (
    <div className="flex flex-col items-start gap-3 p-4 text-sm">
      {first === undefined ? <p className="text-muted-foreground">This server has no agents. Register one with <code>agents</code> or <code>controllers</code>, then restart the server.</p>
        : <><p className="wrap-anywhere text-muted-foreground">This server has no agent {id}.</p><Button size="sm" onClick={() => show({ page: "agents", agentId: first, threadId: null })}>Open {first}</Button></>}
    </div>
  );
}
