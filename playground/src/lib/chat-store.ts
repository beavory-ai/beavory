import {
  BeavoryClientError, type AgentClient, type AgentInfo, type BeavoryClient, type CreateThreadOptions, type JsonObject, type JsonValue,
  type ModelInfo, type ModelRef, type SessionClient, type State, type StateStream, type StreamData, type ThreadClient, type ThreadData,
} from "@beavory/client";

const RETRY_MS = 1_000;
/** How often it asks whether a run that somebody answered or continued has ended. */
const RELEASE_MS = 5_000;
/** How long a message sent into the running answer waits to hear that it left the queue. */
const UNQUEUE_MS = 5_000;
const MAX_RETRY_MS = 15_000;
/** A browser opens at most six connections to one address, shared by all its tabs, and each followed chat holds one. */
const MAX_FOLLOWED_CHATS = 3;
const NOT_FOUND = 404;
const RUNNING: ReadonlySet<string> = new Set(["pending", "running"]);
const STOP_REASON = "Stopped in the playground";
const IMAGE_PREFIX = "image/";
const MAX_TITLE_CHARS = 60;
const CHATS_PER_PAGE = 100;
/** What the server takes in one request. */
const MAX_BODY_BYTES = 16 * 1024 * 1024;
/** What the server's codes mean to somebody who pressed "Continue". */
const RECOVER_REFUSED: Readonly<Record<string, string>> = {
  OwnerActive: "The run still has an owner. After a crash that lasts up to 30 seconds, so try again shortly. If another window runs it, wait there.",
  RecoveryRequired: "The run was cut off during a model call. The model is not asked twice unless the agent has a model.recover hook. Stop this run and send your message again.",
};
/** Tells the page's own Session, which never chats, from the others in the database. */
const OWN_SESSION = { createdBy: "playground" };

export type MessageData = NonNullable<CreateThreadOptions["messages"]>[number];
export type Interrupt = NonNullable<State["interrupt"]>;
export interface ChatError { code: string; message: string }
/** A message that waits behind the running answer. `joining`: it was sent into that answer, which has not read it yet. */
export interface QueuedMessage { id: string; content: MessageData["content"]; joining: boolean }
export interface ChatView {
  threadId: string | null;
  state: State | null;
  connection: "live" | "reconnecting" | "closed";
  /** The run is going on without this chat's Session: another window drives it, or its server was lost. */
  detached: boolean;
  /** The oldest first. Those sent before the page was loaded again are only in `state.queuedInputs`. */
  queue: readonly QueuedMessage[];
  /** Why the chat closed by itself; a failed action rejects instead. */
  error: ChatError | null;
}
/** Remembers Session ids over a reload, as `sessionStorage` does. */
export type Memory = Pick<Storage, "getItem" | "setItem">;
export interface SendOptions { model?: ModelRef; modelOptions?: JsonObject; context?: JsonObject }
export interface Chat {
  get(): ChatView;
  subscribe(listener: () => void): () => void;
  send(input: MessageData, options?: SendOptions): Promise<void>;
  answer(interrupt: Interrupt, value: JsonValue): Promise<void>;
  /** Continues the last run after it failed or was cut off; a finished tool does not run again. */
  recover(): Promise<void>;
  stop(): Promise<void>;
  /** Takes a waiting message back. */
  unqueue(id: string): void;
  /** Sends a waiting message into the running answer: the model reads it before its next request. */
  sendNow(id: string): Promise<void>;
  /** Stops following; a run continues on the server. */
  close(): void;
  /** `null` before the first message, and always for an agent without Sessions. */
  readonly session: SessionClient | null;
}

export const isRunning = (state: State | null): boolean => state !== null && RUNNING.has(state.status);

abstract class BaseChat {
  protected view: ChatView;
  protected readonly closing = new AbortController();
  private readonly listeners = new Set<() => void>();
  constructor(protected readonly agent: AgentClient, threadId: string | null) {
    this.view = { threadId, state: null, connection: "live", detached: false, queue: [], error: null };
  }
  get(): ChatView { return this.view; }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  close(): void {
    this.closing.abort();
    this.update({ connection: "closed" });
  }
  protected update(change: Partial<ChatView>): void {
    this.view = { ...this.view, ...change };
    for (const listener of this.listeners) listener();
  }
}

/** Whether anybody looks: a followed chat holds a connection, and a browser has six for all its tabs. */
class Activity {
  private pausing = new AbortController();
  private resumed: PromiseWithResolvers<void> | null = null;
  /** Aborts when the page stops looking. */
  get signal(): AbortSignal { return this.pausing.signal; }
  get active(): boolean { return this.resumed === null; }
  set(active: boolean): void {
    if (active === this.active) return;
    if (!active) { this.resumed = Promise.withResolvers(); this.pausing.abort(); return; }
    this.pausing = new AbortController();
    this.resumed!.resolve();
    this.resumed = null;
  }
  async wait(): Promise<void> { await this.resumed?.promise; }
}

/** `joining`: the messages there were when it was sent into the running answer. */
interface Sent { input: MessageData; options: SendOptions; control: AbortController; joining: ReadonlySet<string> | null; received: boolean }

class SessionChat extends BaseChat implements Chat {
  session: SessionClient | null = null;
  private opening: Promise<SessionClient> | undefined;
  private following = false;
  private sent: Sent[] = [];
  constructor(agent: AgentClient, threadId: string | null, private readonly activity: Activity, private readonly memory: Memory) {
    super(agent, threadId);
    if (threadId !== null) void this.follow();
  }
  async send(input: MessageData, options: SendOptions = {}): Promise<void> {
    const known = this.view.threadId !== null;
    const session = await this.open(titleOf(input));
    void this.follow();
    // A Session queues behind its own run only; behind another one's the message would fail, seen by nobody.
    // The page may not have heard yet that its own run ended, so the server says whether one still runs.
    if (known && (!this.view.state || isRunning(this.view.state)) && (await session.info()).idle && isRunning(await session.state.get()))
      throw new Error("This chat is being answered from another window. Send your message when that is done.");
    await this.queue(session, input, options);
  }
  unqueue(id: string): void {
    const message = this.take(id);
    if (!message) return;
    this.sent = this.sent.filter(other => other !== message);
    this.update({ queue: this.waiting(this.view.state) });
  }
  async sendNow(id: string): Promise<void> {
    const { state } = this.view, message = this.session && state && this.take(id);
    if (!message) return;
    message.joining = new Set(state.messages.map(({ id }) => id));
    this.update({ queue: this.waiting(state) });
    // Out of the queue first, or it could start on its own as well.
    await this.until(now => now.queuedInputs < state.queuedInputs);
    try { await this.session!.sendSignal({ content: message.input.content }); }
    catch (error) {
      this.sent = this.sent.filter(other => other !== message);
      await this.queue(this.session!, message.input, message.options);
      throw error;
    }
  }
  /** Calls a waiting message back from the server. */
  private take(id: string): Sent | undefined {
    const shown = new Set(this.view.queue.map(({ id }) => id));
    // The others started or were dropped with a failed run. The next count is late, and must not bring one back.
    this.sent = this.sent.filter(({ input, received }) => shown.has(input.id) || !received);
    const message = this.sent.find(({ input, joining }) => input.id === id && !joining);
    message?.control.abort(STOP_REASON);
    return message;
  }
  private async queue(session: SessionClient, input: MessageData, options: SendOptions): Promise<void> {
    const message: Sent = { input, options, control: new AbortController(), joining: null, received: false };
    this.sent.push(message);
    try { await session.followUp(input, { ...options, signal: message.control.signal }); message.received = true; }
    catch (error) { this.sent = this.sent.filter(other => other !== message); throw error; }
    finally { this.update({ queue: this.waiting(this.view.state) }); }
  }
  /** The server tells only how many wait. They start in the order they were sent, so those are the last ones. */
  private waiting(state: State | null): QueuedMessage[] {
    if (!state) return [];
    const started = new Set(state.messages.map(({ id }) => id));
    const joining = this.sent.filter(({ joining, input }) => joining && isRunning(state)
      && !state.messages.some(({ id, role, content }) => role === "user" && !joining.has(id) && JSON.stringify(content) === JSON.stringify(input.content)));
    const queued = this.sent.filter(message => !message.joining && !started.has(message.input.id));
    this.sent = [...joining, ...queued];
    return [...joining, ...state.queuedInputs ? queued.slice(-state.queuedInputs) : []]
      .map(({ input: { id, content }, joining }) => ({ id, content, joining: joining !== null }));
  }
  private async until(check: (state: State) => boolean): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const look = () => { if (this.view.state && check(this.view.state)) resolve(); };
    const stop = this.subscribe(look);
    look();
    try { await Promise.race([promise, sleep(UNQUEUE_MS, this.closing.signal)]); } finally { stop(); }
  }
  async answer(interrupt: Interrupt, value: JsonValue): Promise<void> {
    await (await this.open()).resume({ interrupt, value });
  }
  async recover(): Promise<void> {
    const streamId = this.view.state?.streamId;
    if (!streamId) throw new Error("There is no run to continue");
    await recoverRun(await this.open(), streamId);
    this.update({ detached: false });
  }
  async stop(): Promise<void> { await this.session?.abort({ reason: STOP_REASON }); }
  override close(): void {
    if (this.closing.signal.aborted) return;
    super.close();
    // A busy Session refuses, and keeps running.
    this.session?.dispose().catch(() => { });
  }

  /** A Session has one selected Thread, so each chat has its own. */
  private open(title?: string): Promise<SessionClient> {
    return this.opening ??= (async () => {
      const { threadId } = this.view, known = threadId === null ? null : await this.remembered(threadId);
      const session = this.session = known ?? this.session ?? await this.agent.sessions.create();
      if (threadId === null) this.update({ threadId: (await session.thread.create({ title })).id });
      else if (!known) await session.thread.switch(threadId);
      this.memory.setItem(memoryKey(this.agent.id, this.view.threadId), session.id);
      return session;
    })().catch(error => { this.opening = undefined; throw error; });
  }
  /** The Session this tab used for the chat before: its queue may still wait, and it saves a new one for each look. */
  private async remembered(threadId: string): Promise<SessionClient | null> {
    const id = this.memory.getItem(memoryKey(this.agent.id, threadId));
    if (!id) return null;
    const session = this.agent.sessions.get(id);
    try { return (await session.info()).selectedThreadId === threadId ? session : null; }
    catch (error) { if (isNotFound(error)) return null; throw error; }
  }
  private async follow(): Promise<void> {
    if (this.following) return;
    this.following = true;
    const { signal } = this.closing;
    let delay = RETRY_MS;
    while (!signal.aborted) {
      if (!this.activity.active) { await this.activity.wait(); delay = RETRY_MS; continue; }
      const looking = AbortSignal.any([signal, this.activity.signal]);
      try {
        // The first event is the whole current state, so nothing missed needs its own read.
        const session = await this.open();
        let running = false;
        for await (const { payload: { state } } of await session.state.stream({ signal: looking })) {
          delay = RETRY_MS;
          // Asked when a run begins to show, not at each of its events.
          const detached = isRunning(state) && (running ? this.view.detached : (await session.info()).idle);
          running = isRunning(state);
          this.update({ detached, state, queue: this.waiting(state), threadId: state.threadId ?? this.view.threadId, connection: "live" });
        }
      } catch (error) {
        if (signal.aborted) return;
        if (isNotFound(error)) {
          this.closing.abort();
          this.update({ connection: "closed", error: errorOf(error) });
          return;
        }
      }
      if (looking.aborted) continue;
      this.update({ connection: "reconnecting" });
      await sleep(delay, looking);
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    }
  }
}

/** The page keeps the messages, because the server stores no conversation for an agent without Sessions. */
class MemoryChat extends BaseChat implements Chat {
  readonly session = null;
  private stream: StateStream | null = null;
  private busy = false;
  async send(input: MessageData, options: SendOptions = {}): Promise<void> {
    if (this.view.state?.interrupt) throw new Error("The agent waits for your answer first");
    const messages = [...finished(this.view.state?.messages ?? []), input];
    if (new Blob([JSON.stringify(messages)]).size > MAX_BODY_BYTES) throw new Error("This chat is too large to send again with its files. Start a new chat");
    await this.run(() => this.agent.stream(messages, options));
  }
  answer({ id, threadId, streamId }: Interrupt, value: JsonValue): Promise<void> {
    return this.run(() => this.agent.stream({ resume: { interrupt: { id, threadId, streamId }, value } }));
  }
  async recover(): Promise<void> { throw new Error("This agent stores no run to continue"); }
  async stop(): Promise<void> { await this.stream?.abort(STOP_REASON); }
  /** It has no queue: a message is refused while the agent answers. */
  unqueue(): void { }
  async sendNow(): Promise<void> { }
  override close(): void {
    super.close();
    void this.stop().catch(() => { });
  }

  /** Resolves when the run has started, like a Session's; its end arrives as state. */
  private async run(start: () => Promise<StateStream>): Promise<void> {
    if (this.busy) throw new Error("The agent is still answering");
    this.busy = true;
    try { this.stream = await start(); }
    catch (error) { this.busy = false; throw error; }
    void this.follow(this.stream);
  }
  private async follow(stream: StateStream): Promise<void> {
    try { for await (const { payload: { state } } of stream) this.update({ state }); }
    catch (error) {
      const { state } = this.view;
      if (state && isRunning(state) && !this.closing.signal.aborted)
        this.update({ state: { ...state, status: "failed", error: { ...errorOf(error), name: "Error", source: "beavory", retryable: false } } });
    } finally { this.busy = false; this.stream = null; }
  }
}

export class ChatStore {
  /** Least recently opened first. */
  private chats: { agentId: string; stored: boolean; chat: Chat }[] = [];
  /** Lists, renames, deletes and forks need a Session, but not one with a selected chat. */
  private readonly own = new Map<string, Promise<SessionClient>>();
  private readonly activity = new Activity();
  private readonly closing = new AbortController();
  constructor(private readonly client: BeavoryClient, private readonly memory: Memory) { }
  /** `false` while the page is hidden or the server is away: nothing is followed then. Runs go on. */
  setActive(active: boolean): void { this.activity.set(active); }
  /**
   * `null` starts a new chat, but an agent without Sessions keeps its one chat, which only this page has, unless `fresh`.
   * The same thread gives the same chat while the page still follows it.
   */
  open(agent: AgentInfo, threadId: string | null, fresh = false): Chat {
    const stored = !!agent.links.sessions;
    if (!stored && fresh) this.chats.find(entry => entry.agentId === agent.id)?.chat.close();
    this.chats = this.chats.filter(({ chat }) => chat.get().connection !== "closed");
    const known = stored && threadId === null ? undefined : this.chats.find(entry => entry.agentId === agent.id && (!stored || entry.chat.get().threadId === threadId));
    const client = this.client.getAgent(agent.id);
    const entry = known ?? {
      agentId: agent.id, stored,
      chat: stored ? new SessionChat(client, threadId, this.activity, this.memory) : new MemoryChat(client, null),
    };
    this.chats = [...this.chats.filter(other => other !== entry), entry];
    // An agent without Sessions has its only copy here.
    for (const { chat } of this.chats.filter(({ stored }) => stored).slice(0, -MAX_FOLLOWED_CHATS)) chat.close();
    return entry.chat;
  }
  /** The latest used first. */
  list(agent: AgentInfo, pageSize = CHATS_PER_PAGE): Promise<ThreadData[]> {
    return this.withSession(agent, async session => {
      const chats: ThreadData[] = [];
      let cursor: string | undefined;
      // shortcut: the server only lists the oldest first, so this reads them all; ask it for the newest once it can order.
      do {
        const page = await session.thread.list({ cursor, limit: pageSize });
        chats.push(...page.items);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    });
  }
  /** Goes on with a run of any chat that lost its server; a finished tool does not run again. */
  recover(agent: AgentInfo, { id, threadId, scope }: Pick<StreamData, "id" | "threadId" | "scope">): Promise<void> {
    return this.onThread(agent, threadId, scope, session => recoverRun(session, id));
  }
  answer(agent: AgentInfo, scope: StreamData["scope"], interrupt: { id: string; threadId: string }, value: JsonValue): Promise<void> {
    return this.onThread(agent, interrupt.threadId, scope, async session => { await session.resume({ interrupt, value }); });
  }
  /**
   * Acts on somebody's chat with a Session of its own, so the Session that chat is open in keeps its thread. It has the
   * scope of the run, which its tools see.
   */
  private async onThread(agent: AgentInfo, threadId: string, scope: StreamData["scope"], action: (session: SessionClient) => Promise<void>): Promise<void> {
    const session = await this.client.getAgent(agent.id).sessions.create({ scope, metadata: OWN_SESSION });
    try {
      await session.thread.switch(threadId);
      await action(session);
    } catch (error) {
      session.dispose().catch(() => { });
      throw error;
    }
    void this.release(session);
  }
  /** The run goes on in this Session, and a live Session stays in the server's memory. */
  private async release(session: SessionClient): Promise<void> {
    try {
      do await sleep(RELEASE_MS, this.closing.signal);
      while (!this.closing.signal.aborted && !(await session.info()).idle);
      await session.dispose();
    } catch { /* The server is away or let go of it already. */ }
  }
  /** Reads a stored chat without following it. */
  read<T>(agent: AgentInfo, threadId: string, action: (thread: ThreadClient) => Promise<T>): Promise<T> {
    return this.withSession(agent, session => action(session.thread.get(threadId)));
  }
  /** By the names of the catalog; a model it does not know goes by its id. */
  async models(agent: AgentInfo): Promise<readonly ModelInfo[]> {
    return (await this.withSession(agent, session => session.model.list())).map(model => ({ ...model, name: model.profile.name ?? model.name }));
  }
  /** What an effort means to the provider of `model`, asked with the page's own Session: the chat's may be running. */
  effortOptions(agent: AgentInfo, model: ModelRef | null, level: string): Promise<JsonObject> {
    return this.withSession(agent, async session => {
      // A listed profile is a ModelRef with more fields, which the server refuses.
      const { providerId, modelId } = model ?? agent.model;
      await session.model.switch({ providerId, modelId });
      await session.model.setEffort(level);
      return (await session.model.info()).options ?? {};
    });
  }
  rename(agent: AgentInfo, threadId: string, title: string): Promise<void> {
    return this.withSession(agent, session => session.thread.rename(title, { threadId }));
  }
  /** A copy of the whole chat; the chat itself stays as it is. */
  fork(agent: AgentInfo, threadId: string): Promise<string> {
    return this.withSession(agent, async session => (await session.thread.fork({ threadId })).id);
  }
  async remove(agent: AgentInfo, threadId: string): Promise<void> {
    await this.withSession(agent, session => session.thread.delete({ threadId }));
    for (const { chat } of this.chats.filter(entry => entry.agentId === agent.id && entry.chat.get().threadId === threadId)) chat.close();
  }
  /** A copy of the chat that ends with `messageId`; the chat itself stays as it is. */
  async restore(agent: AgentInfo, chat: Chat, messageId: string): Promise<Chat> {
    const threadId = chat.get().threadId!;
    return this.open(agent, (await this.withSession(agent, session => session.thread.fork({ threadId, atMessageId: messageId }))).id);
  }
  /** Sends `input` in a copy of the chat that ends before `messageId`; the chat itself stays as it is. */
  async editAndSend(agent: AgentInfo, chat: Chat, messageId: string, input: MessageData, options?: SendOptions): Promise<Chat> {
    const { state, threadId } = chat.get();
    const messages = state?.messages ?? [];
    const index = messages.findIndex(message => message.id === messageId);
    if (index < 0) throw new Error("This message is not in this chat any more");
    const before = messages[index - 1];
    const edited = before && threadId ? await this.restore(agent, chat, before.id) : this.open(agent, null);
    await edited.send(input, options);
    return edited;
  }
  /** A server that restarted without its data does not know the Session any more, so a 404 tries once with a new one. */
  private async withSession<T>(agent: AgentInfo, action: (session: SessionClient) => Promise<T>): Promise<T> {
    const { sessions } = this.client.getAgent(agent.id), key = memoryKey(agent.id, null), id = this.memory.getItem(key);
    if (id && !this.own.has(agent.id)) this.own.set(agent.id, Promise.resolve(sessions.get(id)));
    const known = this.own.get(agent.id);
    try { if (known) return await action(await known); }
    catch (error) { if (!isNotFound(error)) throw error; }
    if (!known || this.own.get(agent.id) === known) {
      const created = sessions.create({ metadata: OWN_SESSION });
      this.own.set(agent.id, created);
      created.then(session => this.memory.setItem(key, session.id), () => { if (this.own.get(agent.id) === created) this.own.delete(agent.id); });
    }
    return action(await this.own.get(agent.id)!);
  }
  dispose(): void { this.closing.abort(); for (const { chat } of this.chats.splice(0)) chat.close(); }
}

/** `null` is the page's own Session. */
const memoryKey = (agentId: string, threadId: string | null): string => JSON.stringify(["session", agentId, threadId]);

/** `crypto.randomUUID` is missing on a page served over plain HTTP from another machine. */
function newId(): string { return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join(""); }

export function userMessage(text: string, files: readonly { mediaType: string; data: string }[]): MessageData {
  return {
    schemaVersion: 1, id: newId(), role: "user",
    content: [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...files.map(({ mediaType, data }) => ({ type: mediaType.startsWith(IMAGE_PREFIX) ? "image" as const : "file" as const, mediaType, data })),
    ],
  };
}

/** The start of the first message names a new chat; files alone leave it without a name. */
function titleOf(input: MessageData): string | undefined {
  const text = input.content.map(part => part.type === "text" ? part.text : "").join(" ").replace(/\s+/g, " ").trim();
  return (text.length > MAX_TITLE_CHARS ? text.slice(0, MAX_TITLE_CHARS).toWellFormed().trimEnd() + "…" : text) || undefined;
}

async function recoverRun(session: SessionClient, streamId: string): Promise<void> {
  try { await session.recover({ streamId }); }
  catch (error) {
    const why = error instanceof BeavoryClientError && error.remote && RECOVER_REFUSED[error.remote.code];
    throw why ? new Error(why, { cause: error }) : error;
  }
}

const isNotFound = (error: unknown): boolean => error instanceof BeavoryClientError && error.status === NOT_FOUND;

export function errorOf(error: unknown): ChatError {
  if (error instanceof BeavoryClientError && error.remote) return { code: error.remote.code, message: error.remote.message };
  return { code: "Error", message: error instanceof Error ? error.message : String(error) };
}

/** Without a half-written answer, and without a tool call that never got its result: a model refuses both. */
function finished(messages: State["messages"]): MessageData[] {
  const answered = new Set(messages.map(message => message.toolCallId));
  const calls = new Set<string>();
  return messages.filter(message => {
    if (message.role === "tool") return calls.has(message.toolCallId!);
    if (message.content.some(part => "partId" in part)) return false;
    const own = message.content.flatMap(part => part.type === "tool-call" ? [part.toolCallId] : []);
    if (!own.every(id => answered.has(id))) return false;
    for (const id of own) calls.add(id);
    return true;
  }) as MessageData[];
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done);
  });
}
