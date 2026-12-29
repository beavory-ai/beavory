import {
  BeavoryClientError, type AgentClient, type AgentInfo, type BeavoryClient, type CreateThreadOptions, type JsonObject, type JsonValue,
  type ModelRef, type SessionClient, type State, type StateStream,
} from "@beavory/client";

const RETRY_MS = 1_000;
const MAX_RETRY_MS = 15_000;
/** A browser opens at most six connections to one address, shared by all its tabs, and each followed chat holds one. */
const MAX_FOLLOWED_CHATS = 3;
const NOT_FOUND = 404;
const RUNNING: ReadonlySet<string> = new Set(["pending", "running"]);
const STOP_REASON = "Stopped in the playground";
const IMAGE_PREFIX = "image/";
const MAX_TITLE_CHARS = 60;

export type MessageData = NonNullable<CreateThreadOptions["messages"]>[number];
export type Interrupt = NonNullable<State["interrupt"]>;
export interface ChatError { code: string; message: string }
export interface ChatView {
  threadId: string | null;
  state: State | null;
  connection: "live" | "reconnecting" | "closed";
  /** Why the chat closed by itself; a failed action rejects instead. */
  error: ChatError | null;
}
export interface SendOptions { model?: ModelRef; context?: JsonObject }
export interface Chat {
  get(): ChatView;
  subscribe(listener: () => void): () => void;
  send(input: MessageData, options?: SendOptions): Promise<void>;
  answer(interrupt: Interrupt, value: JsonValue): Promise<void>;
  stop(): Promise<void>;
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
    this.view = { threadId, state: null, connection: "live", error: null };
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

class SessionChat extends BaseChat implements Chat {
  session: SessionClient | null = null;
  private opening: Promise<SessionClient> | undefined;
  private following = false;
  constructor(agent: AgentClient, threadId: string | null) {
    super(agent, threadId);
    if (threadId !== null) void this.follow();
  }
  async send(input: MessageData, options: SendOptions = {}): Promise<void> {
    const session = await this.open(titleOf(input));
    void this.follow();
    await session.followUp(input, options);
  }
  async answer(interrupt: Interrupt, value: JsonValue): Promise<void> {
    await (await this.open()).resume({ interrupt, value });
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
      const session = this.session ??= await this.agent.sessions.create();
      if (this.view.threadId !== null) await session.thread.switch(this.view.threadId);
      else this.update({ threadId: (await session.thread.create({ title })).id });
      return session;
    })().catch(error => { this.opening = undefined; throw error; });
  }
  private async follow(): Promise<void> {
    if (this.following) return;
    this.following = true;
    const { signal } = this.closing;
    let delay = RETRY_MS;
    while (!signal.aborted) {
      try {
        // The first event is the whole current state, so nothing missed needs its own read.
        for await (const { payload: { state } } of await (await this.open()).state.stream({ signal })) {
          delay = RETRY_MS;
          this.update({ state, threadId: state.threadId ?? this.view.threadId, connection: "live" });
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof BeavoryClientError && error.status === NOT_FOUND) {
          this.closing.abort();
          this.update({ connection: "closed", error: errorOf(error) });
          return;
        }
      }
      if (signal.aborted) return;
      this.update({ connection: "reconnecting" });
      await sleep(delay, signal);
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
    const before = finished(this.view.state?.messages ?? []);
    await this.run(() => this.agent.stream([...before, input], options));
  }
  answer({ id, threadId, streamId }: Interrupt, value: JsonValue): Promise<void> {
    return this.run(() => this.agent.stream({ resume: { interrupt: { id, threadId, streamId }, value } }));
  }
  async stop(): Promise<void> { await this.stream?.abort(STOP_REASON); }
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
  constructor(private readonly client: BeavoryClient) { }
  /** `null` starts a new chat. The same thread gives the same chat while the page still follows it. */
  open(agent: AgentInfo, threadId: string | null): Chat {
    this.chats = this.chats.filter(({ chat }) => chat.get().connection !== "closed");
    const known = threadId === null ? undefined : this.chats.find(entry => entry.agentId === agent.id && entry.chat.get().threadId === threadId);
    const client = this.client.getAgent(agent.id);
    const entry = known ?? {
      agentId: agent.id, stored: !!agent.links.sessions,
      chat: agent.links.sessions ? new SessionChat(client, threadId) : new MemoryChat(client, null),
    };
    this.chats = [...this.chats.filter(other => other !== entry), entry];
    // An agent without Sessions has its only copy here.
    for (const { chat } of this.chats.filter(({ stored }) => stored).slice(0, -MAX_FOLLOWED_CHATS)) chat.close();
    return entry.chat;
  }
  dispose(): void { for (const { chat } of this.chats.splice(0)) chat.close(); }
}

export function userMessage(text: string, files: readonly { mediaType: string; data: string }[]): MessageData {
  return {
    schemaVersion: 1, id: crypto.randomUUID(), role: "user",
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
