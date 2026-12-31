import { Fragment, useEffect, useMemo, useState, type MouseEvent } from "react";
import type { AgentInfo, BeavoryClient, State, StreamData } from "@beavory/client";
import { BookmarkIcon } from "lucide-react";
import { explainError } from "@/lib/explain-error";
import { Hero } from "@/components/hero";
import { Button } from "@/components/ui/button";
import { Marker, MarkerContent } from "@/components/ui/marker";
import { MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport } from "@/components/ui/message-scroller";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { QueuedMessages } from "@/features/chat/queued-messages";
import { Approval, problemOf } from "@/features/chat/approval";
import { Composer } from "@/features/chat/composer";
import { ModelPicker } from "@/features/chat/model-picker";
import type { Settings } from "@/features/inspector/agent-panel";
import { AnswerMessage, UserMessage } from "@/features/chat/message";
import { RunFeedback } from "@/features/evals/feedback";
import { useScorers } from "@/hooks/use-scorers";
import { useStore } from "@/hooks/use-store";
import { errorOf, isRunning, userMessage, type Chat, type ChatStore, type MessageData, type SendOptions } from "@/lib/chat-store";
import { time } from "@/lib/format";
import { readAll } from "@/lib/read-all";
import { whyClosed } from "@/lib/runs";
import { transcript } from "@/lib/transcript";

const UNSAFE_FORK = "UnsafeForkPoint";

/** Opening a step is reading, not following: without this the list goes to its end as it grows, and what was clicked is gone. */
function stayHere({ target }: MouseEvent) {
  // The scroller stops following when the user scrolls, and offers no other way to say so.
  if (target instanceof Element && target.closest("[data-slot=collapsible-trigger]")) target.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
}

interface Props {
  client: BeavoryClient;
  /** Whether it is the page to see. Coming back reads the feedback again, which another page can change. */
  active: boolean;
  agent: AgentInfo;
  chat: Chat;
  store: ChatStore;
  /** What the next run uses instead of the agent's own; throws when a value is missing or wrong. */
  options: () => Promise<SendOptions>;
  settings: Settings;
  onSettings: (settings: Partial<Settings>) => void;
  onEdited: (copy: Chat) => void;
  /** A message reached the server, maybe after the user opened another chat. */
  onSent: () => void;
  onShowRun: (messageIds: readonly string[]) => void;
}

export function ChatScreen({ client, active, agent, chat, store, options, settings, onSettings, onEdited, onSent, onShowRun }: Props) {
  const { state, connection, detached, queue, error, threadId } = useStore(chat);
  const [editProblem, setEditProblem] = useState("");
  const stored = agent.links.sessions !== undefined;
  const entries = useMemo(() => state ? transcript(state) : [], [state]);
  const running = isRunning(state), opened = state !== null, count = entries.length;
  const [runs, setRuns] = useState<readonly StreamData[]>([]), hasEvals = !!useScorers(client).value?.scorers;
  useEffect(() => {
    if (!stored || !threadId || !opened || running) return;
    let current = true;
    // Without them the answers miss their time and thumbs only.
    readAll(options => chat.session!.thread.get(threadId).listStreams(options)).then(read => { if (current) setRuns(read); }, () => { });
    return () => { current = false; };
  }, [chat, stored, threadId, opened, running, count]);
  const copy = async (make: () => Promise<Chat>) => {
    setEditProblem("");
    try { onEdited(await make()); }
    catch (problem) {
      const { code, message } = errorOf(problem);
      setEditProblem(code === UNSAFE_FORK ? "The chat cannot continue from there: a tool call before it has no result." : message);
      throw problem;
    }
  };
  const recover = async () => {
    setEditProblem("");
    try { await chat.recover(); } catch (problem) { setEditProblem(errorOf(problem).message); }
  };
  /** Told here: a refused answer takes the question away for a moment, and what it said with it. */
  const answer = async (...given: Parameters<typeof chat.answer>) => {
    setEditProblem("");
    try { await chat.answer(...given); } catch (problem) { setEditProblem(problemOf(problem)); }
  };
  const edit = (messageId: string, text: string) => copy(async () => store.editAndSend(agent, chat, messageId, userMessage(text, []), await options()));
  if (connection === "closed" && error) return (
    <div className="grid flex-1 place-items-center p-6 text-center text-sm">
      <p role="alert">This chat is not on the server any more.<br /><span className="text-muted-foreground">{error.message}</span></p>
    </div>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <MessageScrollerProvider autoScroll>
        <MessageScroller className="min-h-0 flex-1">
          <MessageScrollerViewport>
            <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-6 px-4 py-4" aria-busy={running} onClickCapture={stayHere}>
              {!state && (threadId ? <Spinner className="mx-auto" aria-label="Opening the chat" /> : <Welcome agent={agent} stored={stored} />)}
              {entries.map((entry, index) => {
                const asked = entries[index - 1], run = entry.kind === "answer" ? runs.find(({ outputMessageIds }) => outputMessageIds.some(id => entry.messageIds.includes(id))) : undefined;
                return <Fragment key={entry.id}>
                  <MessageScrollerItem messageId={entry.id} scrollAnchor={entry.kind === "user"}>
                    {entry.kind === "user"
                      ? <UserMessage entry={entry} onEdit={stored && entry.parts.every(part => part.type === "text") ? text => edit(entry.id, text) : undefined} />
                      : <AnswerMessage entry={entry} running={running && entry === entries.at(-1)} onShowRun={stored ? () => onShowRun(entry.messageIds) : undefined}
                        onAgain={stored && asked?.kind === "user" ? () => copy(async () => store.editAndSend(agent, chat, asked.id, { ...userMessage("", []), content: asked.parts } as MessageData, await options())).catch(() => { }) : undefined}
                        run={run && <>{hasEvals && active && <RunFeedback client={client} agentId={agent.id} streamId={run.id} />}<time dateTime={run.startedAt} className="ml-1">{time(run.startedAt)}</time></>} />}
                  </MessageScrollerItem>
                  {stored && entry.kind === "answer" && entry !== entries.at(-1) && (
                    <Checkpoint label="Checkpoint" action="Restore" hint="Continue from here in a copy. This chat stays as it is."
                      onAction={() => copy(() => store.restore(agent, chat, entry.messageIds.at(-1)!)).catch(() => { })} />
                  )}
                </Fragment>;
              })}
              {state && <Outcome state={state} waiting={running && !detached && entries.at(-1)?.kind === "user"} />}
              {stored && (detached || state?.status === "failed" || state?.status === "interrupted") && (
                <Checkpoint label={state?.status === "failed" ? "Stopped at the last finished step" : "This run may have been cut off"} action="Continue"
                  hint="Goes on from the last saved step. Finished tools do not run again." onAction={recover} />
              )}
              {editProblem && <p role="alert" className="text-sm text-destructive">{editProblem}</p>}
              {state?.interrupt && <Approval key={state.interrupt.id} interrupt={state.interrupt} tools={state.tools} onAnswer={value => answer(state.interrupt!, value)} />}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton />
        </MessageScroller>
      </MessageScrollerProvider>
      <div className="mx-auto w-full max-w-3xl px-4 pb-4">
        <Composer running={running}
          onSend={async (text, files) => { await chat.send(userMessage(text, files), await options()); onSent(); }} onStop={() => chat.stop()}
          controls={attempt => <ModelPicker store={store} agent={agent} settings={settings} onSettings={onSettings} attempt={attempt} />}>
          {connection === "reconnecting" && <p role="status" className="text-xs text-muted-foreground">Reconnecting to the server</p>}
          <QueuedMessages queue={queue} count={state?.queuedInputs ?? 0} onCancel={id => chat.unqueue(id)}
            onSendNow={running && !detached && !state?.interrupt ? async id => {
              setEditProblem("");
              try { await chat.sendNow(id); } catch (problem) { setEditProblem(errorOf(problem).message); }
            } : undefined} />
        </Composer>
      </div>
    </div>
  );
}

/** After AI Elements' Checkpoint; Beavory restores in a copy, so nothing is lost. */
function Checkpoint({ label, action, hint, onAction }: { label: string; action: string; hint: string; onAction: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <Marker variant="separator">
      <MarkerContent className="inline-flex items-center gap-2 text-xs">
        <BookmarkIcon className="size-3.5" />{label}
        <Tooltip>
          <TooltipTrigger render={<Button size="xs" variant="outline" disabled={busy} onClick={() => { setBusy(true); void onAction().finally(() => setBusy(false)); }}>{action}</Button>} />
          <TooltipContent>{hint}</TooltipContent>
        </Tooltip>
      </MarkerContent>
    </Marker>
  );
}

function Welcome({ agent, stored }: { agent: AgentInfo; stored: boolean }) {
  return (
    <Hero title={`What should ${agent.id} do?`}>
      <p>Send an input to see each model and tool call it makes.</p>
      {!stored && <p>This agent does not store its chats. They end when you close this tab.</p>}
    </Hero>
  );
}

/** How the last run ended, when the messages alone do not show it. */
function Outcome({ state, waiting }: { state: State; waiting: boolean }) {
  if (waiting) return <Spinner aria-label="The agent is working" className="text-muted-foreground" />;
  switch (state.status) {
    case "failed": return (
      <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
        <p className="font-medium text-destructive">The run failed{state.error && <>: <code>{state.error.code}</code></>}</p>
        {state.error && <p className="wrap-anywhere">{explainError(state.error)}</p>}
      </div>
    );
    case "stopped": return <p className="text-sm text-muted-foreground">The agent stopped: {state.reason}</p>;
    case "cancelled": return <p className="text-sm text-muted-foreground">{whyClosed(state.reason)}</p>;
    case "interrupted": return <p role="alert" className="text-sm text-muted-foreground">This run was cut off before it finished, for example by a restart.</p>;
    default: return null;
  }
}
