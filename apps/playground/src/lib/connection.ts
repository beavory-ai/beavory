import { BeavoryClient, BeavoryClientError, type AgentInfo } from "@beavory/client";

const RETRY_MS = 2_000;
const STATUS = { UNAUTHORIZED: 401, FORBIDDEN: 403, BAD_GATEWAY: 502 } as const;
const SERVER_UNREACHABLE = "ServerUnreachable";
const ABORT_ERROR = "AbortError";
const PLAYGROUND_STOPPED = "The playground is not running. Start it again with beavory dev";
const HEADER_SAFE = /^[\x21-\x7e]+$/;

export type ConnectionState =
  | { status: "connecting" }
  /** `agents` are the ones known before, so an open chat stays on the page. */
  | { status: "offline"; message: string; agents: readonly AgentInfo[] }
  | { status: "unauthorized"; rejected: boolean; agents: readonly AgentInfo[] }
  | { status: "forbidden" }
  | { status: "ready"; agents: readonly AgentInfo[] };

/** The page's one Beavory server: every request goes through it, so any of them notices that the server is gone. */
export class Connection {
  readonly client: BeavoryClient;
  private state: ConnectionState = { status: "connecting" };
  private agents: readonly AgentInfo[] = [];
  /** In memory only, so closing the tab forgets it. */
  private token: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<() => void>();
  private readonly send: typeof fetch;

  constructor({ baseURL, fetch: send = globalThis.fetch.bind(globalThis) }: { baseURL: string; fetch?: typeof fetch }) {
    this.send = send;
    this.client = new BeavoryClient({ baseURL, credentials: "omit", fetch: (input, init) => this.fetch(input, init) });
  }

  get signedIn(): boolean { return this.token !== undefined; }
  get(): ConnectionState { return this.state; }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async check(): Promise<void> {
    clearTimeout(this.timer);
    const before = this.state;
    try {
      this.agents = await this.client.listAgents();
      this.set({ status: "ready", agents: this.agents });
    } catch (error) {
      // A single route may refuse; only the agent list decides that nothing is allowed.
      if (error instanceof BeavoryClientError && error.status === STATUS.FORBIDDEN) this.set({ status: "forbidden" });
      // `fetch` has already set the state of a missing server and of an unknown user.
      else if (this.state === before) this.offline(messageOf(error));
    }
  }

  signIn(token: string): Promise<void> {
    const value = token.trim();
    if (!HEADER_SAFE.test(value)) { this.set({ status: "unauthorized", rejected: true, agents: this.agents }); return Promise.resolve(); }
    this.token = value;
    return this.check();
  }
  dispose(): void { clearTimeout(this.timer); this.listeners.clear(); }

  private async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers);
    if (this.token) headers.set("authorization", "Bearer " + this.token);
    let response: Response;
    try { response = await this.send(input, { ...init, headers }); }
    catch (error) {
      if (!init?.signal?.aborted && (error as Error).name !== ABORT_ERROR) this.offline(PLAYGROUND_STOPPED);
      throw error;
    }
    if (response.status === STATUS.BAD_GATEWAY) {
      const body = await response.clone().json().catch(() => undefined) as { error?: { code?: string; message?: string } } | undefined;
      // The server also answers 502, when a model provider fails.
      if (!body?.error || body.error.code === SERVER_UNREACHABLE) this.offline(body?.error?.message ?? `The server answered ${response.status}`);
    }
    if (response.status === STATUS.UNAUTHORIZED) this.set({ status: "unauthorized", rejected: this.token !== undefined, agents: this.agents });
    return response;
  }
  private offline(message: string): void {
    this.set({ status: "offline", message, agents: this.agents });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.check(); }, RETRY_MS);
  }
  private set(state: ConnectionState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

export function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error); }
