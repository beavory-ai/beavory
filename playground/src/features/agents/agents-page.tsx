import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeftIcon, PanelLeftIcon, PanelRightIcon } from "lucide-react";
import type { AgentInfo, ThreadData } from "@beavory/client";
import { Bar } from "@/components/bar";
import { Column, Columns, Divider } from "@/components/columns";
import { Lane } from "@/components/lane";
import { Side } from "@/components/side";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ChatScreen } from "@/features/chat/chat-screen";
import { AgentPanel, type Settings } from "@/features/inspector/agent-panel";
import { RunPanel } from "@/features/inspector/run-panel";
import { ChatMenu, ChatsPanel, Rename, titleOf, type ChatOrder } from "@/features/threads/chat-list";
import { DETAILS_BESIDE } from "@/features/system/split";
import { useMedia } from "@/hooks/use-media";
import { usePolled } from "@/hooks/use-polled";
import { usePicked, useStore } from "@/hooks/use-store";
import { stillThere } from "@/lib/agent-tools";
import { errorOf, isRunning, type Chat, type ChatStore, type SendOptions } from "@/lib/chat-store";
import type { Connection } from "@/lib/connection";
import { describeForm, readForm } from "@/lib/json-form";
import { isPinned, savedPins, setPinned } from "@/lib/pins";
import { routePath, type Route } from "@/lib/route";
import { listRuns } from "@/lib/run-list";
import { RUNS_PER_PAGE } from "@/lib/runs";

const CHATS_WIDTH = 200, MESSAGES_MIN = 300;

type DetailsTab = "agent" | "trace";
export interface Open { agentId: string; chat: Chat; key: number }

interface Props {
  connection: Connection; store: ChatStore; agents: readonly AgentInfo[]; agent: AgentInfo; open: Open;
  /** Whether it is the page to see: under another one it keeps the chat and its draft. */
  active: boolean;
  show: (route: Route, chat?: Chat, replace?: boolean) => void;
  settings: Settings; onSettings: (settings: Partial<Settings>) => void;
}

/** Runs one agent. Two areas lie beside each other, each as wide as the user drags it: the chat, with the list of chats inside it, and the configuration with the trace. */
export function AgentsPage({ connection, store, agents, agent, open: { chat, key }, active, show, settings, onSettings }: Props) {
  const state = useStore(connection);
  // Not the whole chat, which changes with every word.
  const threadId = usePicked(chat, view => view.threadId), running = usePicked(chat, view => isRunning(view.state));
  const [chats, setChats] = useState<readonly ThreadData[]>([]), [problem, setProblem] = useState("");
  const beside = useMedia(DETAILS_BESIDE);
  const [tab, setTab] = useState<DetailsTab>("agent"), [sheet, setSheet] = useState<"chats" | "details" | null>(null);
  const [shown, setShown] = useState<readonly string[]>([]);
  const stored = agent.links.sessions !== undefined, online = state.status === "ready", locked = state.status === "unauthorized";

  const [order, setOrder] = useState<ChatOrder>("active"), watching = active && online && stored, { client } = connection;
  // One text, so that nothing changes while the same chats run.
  const { value: busy } = usePolled(useCallback(async () => {
    const { rows } = watching ? await listRuns(client, "agents", [agent.id], { status: "running", since: null, limit: RUNS_PER_PAGE }) : { rows: [] };
    return JSON.stringify(rows.flatMap(({ run }) => "threadId" in run ? [run.threadId] : []).sort());
  }, [client, agent.id, watching]));
  // This page knows about its own chat at once.
  const runningChats = useMemo(() => {
    const ids = new Set<string>(JSON.parse(busy ?? "[]"));
    if (threadId !== null) ids[running ? "add" : "delete"](threadId);
    return ids;
  }, [busy, running, threadId]);

  const [pins, setPins] = useState(savedPins), pinned = useMemo(() => new Set(chats.flatMap(({ id }) => isPinned(pins, agent.id, id) ? [id] : [])), [chats, pins, agent.id]);
  /** The chat whose name is written in the head. */
  const [renaming, setRenaming] = useState<string | null>(null);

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
  useEffect(() => { if (online) void refresh(); }, [refresh, threadId, running, online, busy]);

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
  const openDetails = (tab: DetailsTab) => { setTab(tab); if (!beside) setSheet("details"); };
  // The list and a message under way outlive a render, so both call the latest version of what they were given.
  const latest = useRef({ refresh, open: (_id: string) => { }, rename: async (_id: string, _title: string) => { }, fork: async (_id: string) => { }, pin: (_id: string, _pinned: boolean) => { }, remove: async (_id: string) => { } });
  latest.current = {
    refresh,
    open: id => go(at(id)),
    rename: async (id, title) => { await change(store.rename(agent, id, title)); },
    fork: async id => {
      try { go(at(await store.fork(agent, id))); setProblem(""); } catch (error) { setProblem(errorOf(error).message); }
    },
    pin: (id, on) => setPins(now => setPinned(now, agent.id, id, on)),
    remove: async id => {
      if (!await change(store.remove(agent, id))) return;
      latest.current.pin(id, false);
      if (id === chat.get().threadId) show(at(null));
    },
  };
  const [actions] = useState(() => ({
    onOpen: (id: string) => latest.current.open(id), onRename: (id: string, title: string) => latest.current.rename(id, title), onFork: (id: string) => latest.current.fork(id), onPin: (id: string, on: boolean) => latest.current.pin(id, on), onRemove: (id: string) => latest.current.remove(id),
  }));
  const options = async (): Promise<SendOptions> => {
    const form = agent.contextJsonSchema && describeForm(agent.contextJsonSchema), profile = settings.model?.profile;
    try {
      const context = form ? readForm(form, settings.context) : undefined, disabledTools = await stillThere(connection.client, agent, settings.disabledTools);
      return {
        ...(profile ? { model: { providerId: profile.providerId, modelId: profile.modelId } } : {}),
        ...(settings.effort ? { modelOptions: settings.effort.options } : {}),
        ...(disabledTools.length ? { disabledTools } : {}),
        ...(context === undefined ? {} : { context: context as SendOptions["context"] }),
      };
    } catch (error) {
      openDetails("agent");
      throw error;
    }
  };
  const current = chats.find(({ id }) => id === threadId), title = threadId === null ? "New chat" : titleOf(current ?? { id: threadId, metadata: {} });
  const heading = current && renaming === current.id ? <Rename title={title} onDone={name => { setRenaming(null); if (name) void actions.onRename(current.id, name); }} /> : title;
  // Gone while the name is written: a closing menu would take the focus back to its button.
  const menu = current && renaming !== current.id && <ChatMenu key={current.id} label="Options for this chat" pinned={pinned.has(current.id)} onPin={on => actions.onPin(current.id, on)} onRename={() => setRenaming(current.id)} onFork={() => void actions.onFork(current.id)} onRemove={() => void actions.onRemove(current.id)} />;
  const startNew = () => go(at(null), store.open(agent, null, true));
  const chatList = <ChatsPanel key={agent.id} agentId={agent.id} stored={stored} problem={problem} chats={chats} current={threadId} running={runningChats} pinned={pinned} order={order} onOrder={setOrder} onNew={startNew} {...actions} />;
  /** Once it was looked at, the trace keeps its place; until then nothing is read for it. */
  const traced = useRef(false);
  if (tab === "trace") traced.current = true;
  const details = (
    <Tabs value={tab} onValueChange={value => setTab(value as DetailsTab)} className="h-full min-h-0 flex-1 gap-0">
      <div className="flex h-11 shrink-0 items-center border-b px-3"><TabsList><TabsTrigger value="agent" className="px-3">Agent</TabsTrigger><TabsTrigger value="trace" className="px-3">Trace</TabsTrigger></TabsList></div>
      <TabsContent value="agent" className="min-h-0 overflow-y-auto p-3">
        <div className="max-w-2xl"><AgentPanel client={connection.client} agents={agents} agent={agent} onAgent={agentId => go({ page: "agents", agentId, threadId: null })} settings={settings} onSettings={onSettings} /></div>
      </TabsContent>
      <TabsContent value="trace" keepMounted={traced.current} className="min-h-0"><RunPanel key={key} chat={chat} stored={stored} shown={shown} visible={tab === "trace"} /></TabsContent>
    </Tabs>
  );
  return (
    <>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col" hidden={!active}>
        <Bar title={beside ? agent.id : heading} back={<Button variant="ghost" size={beside ? "sm" : "icon-sm"} aria-label="All agents" className="text-muted-foreground" onClick={() => go({ page: "agents", agentId: null, threadId: null })}><ChevronLeftIcon />{beside && "All agents"}</Button>}>
          {!beside && <>
            {menu}
            <Button variant="ghost" size="icon-sm" aria-label="Chats" onClick={() => setSheet("chats")}><PanelLeftIcon /></Button>
            <Button variant="ghost" size="icon-sm" aria-label="Configuration" onClick={() => setSheet("details")}><PanelRightIcon /></Button>
          </>}
        </Bar>
        <Columns id="agent" shown={beside ? ["chat", "configuration"] : ["chat"]}>
          <Column id="chat" min={beside ? CHATS_WIDTH + MESSAGES_MIN : 0}>
            <Lane title="Chat" heading={heading} action={menu} bare={!beside}>
              <Columns id="chat" shown={beside ? ["chats", "messages"] : ["messages"]}>
                {beside && <Column id="chats" size={CHATS_WIDTH} min={CHATS_WIDTH}>{chatList}</Column>}
                {beside && <Divider label="Width of the chats" />}
                <Column id="messages" min={beside ? MESSAGES_MIN : 0}>
                  <ChatScreen key={key} client={connection.client} active={active} agent={agent} chat={chat} store={store} options={options} settings={settings} onSettings={onSettings} onSent={() => void latest.current.refresh()}
                    onEdited={copy => show(at(copy.get().threadId), copy)}
                    onShowRun={ids => { setShown(ids); openDetails("trace"); }} />
                </Column>
              </Columns>
            </Lane>
          </Column>
          {beside && <Divider label="Width of the configuration" />}
          {beside && <Column id="configuration" size="46%" min={320}><Lane title="Configuration">{details}</Lane></Column>}
        </Columns>
      </main>
      {/* Sheets lie above everything, the sign-in too. */}
      {!beside && <>
        <Side side="left" title="Chats" open={sheet === "chats" && !locked && active} onOpen={open => setSheet(open ? "chats" : null)}><div className="flex h-full min-h-0 flex-col">{chatList}</div></Side>
        <Side side="right" title="Configuration" open={sheet === "details" && !locked && active} onOpen={open => setSheet(open ? "details" : null)}><div className="flex h-full min-h-0 flex-col pt-10">{details}</div></Side>
      </>}
    </>
  );
}
