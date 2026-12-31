import { logFailureOf } from "../http/error-view.js";
import { EventEnvelope, stateChanged, stream, thread, errorInfo, type ErrorInfo, type RuntimeState, type Session } from "@beavory/core";
import { BeavoryServerError } from "../errors.js";

type StateEvent = EventEnvelope<{ state: RuntimeState }>;
const THREAD_UNAVAILABLE = { code: "ThreadNotFound", message: "Selected Thread is unavailable" } as const;
const CANCELLED_STATUS = "cancelled";
const LIFECYCLE_EVENTS = new Set<string>([stream.started, stream.resumed, stream.end, stream.suspended, stream.error]);
interface ThreadView { streamId: string; handleId?: string; awaitingHandle?: boolean; state?: RuntimeState; active: boolean; deleted?: boolean }
interface SessionView {
  controllerId: string;
  session: Session;
  listeners: Map<(event: StateEvent) => void, () => void>;
  detach: () => void;
  localError?: ErrorInfo;
  threadKey?: string;
}

export class ThreadStateHub {
  private closed = false;
  private readonly threads = new Map<string, ThreadView>();
  private readonly sessions = new Map<Session, SessionView>();
  private readonly viewers = new Map<string, Set<SessionView>>();
  private sequence = 0;
  private key(controllerId: string, threadId: string) { return JSON.stringify([controllerId, threadId]); }

  observe(event: EventEnvelope): void {
    if (this.closed) return;
    if (!event.controllerId || !event.threadId) return;
    if (event.type !== stateChanged && event.type !== thread.deleted && !LIFECYCLE_EVENTS.has(event.type)) return;
    if (event.type === stream.error && event.payload.target === "consumer") return;
    const key = this.key(event.controllerId, event.threadId);
    let view = this.threads.get(key);
    if (event.type === stream.started || event.type === stream.resumed) {
      if (!event.streamId) return;
      if (event.handleId && view?.streamId === event.streamId && (!view.handleId || view.handleId === event.handleId)) {
        view.handleId = event.handleId;
        view.awaitingHandle = false;
      } else {
        view = {
          streamId: event.streamId, handleId: event.handleId,
          awaitingHandle: event.type === stream.resumed && !event.handleId, active: true
        };
        this.threads.set(key, view);
        for (const slot of this.viewers.get(key) ?? []) slot.localError = undefined;
      }
    } else if (event.type === thread.deleted) {
      view ??= { streamId: "", active: false };
      view.deleted = true;
      this.threads.set(key, view);
    } else if (event.type === stream.end && event.payload.status === CANCELLED_STATUS && event.streamId && event.handleId
      && (!view || (!view.deleted && !view.active && view.streamId === event.streamId))) {
      // A committed cancellation of waiting work can arrive on a fresh handle.
      this.threads.set(key, { streamId: event.streamId, handleId: event.handleId, active: false });
      this.prune(key);
      return;
    } else if (view && event.streamId === view.streamId &&
      (!event.handleId || event.handleId === view.handleId || (!view.handleId && !view.awaitingHandle))) {
      if (event.type === stateChanged) {
        if (!event.handleId) return;
        view.handleId ??= event.handleId;
        view.state = event.payload.state;
      }
      if (event.type === stream.end || event.type === stream.suspended || event.type === stream.error) view.active = false;
    } else return;
    for (const slot of this.viewers.get(key) ?? []) this.publish(slot);
    // state.changed arrives per token and never ends a view; lifecycle, deletion and removal release views.
    if (event.type !== stateChanged) this.prune(key);
  }

  attach(controllerId: string, session: Session): void {
    if (this.closed) return;
    if (session.isDisposed() || this.sessions.has(session)) return;
    const slot: SessionView = { controllerId, session, listeners: new Map(), detach: () => { } };
    this.sessions.set(session, slot);
    this.select(slot, session.thread.getId());
    slot.detach = session.subscribe(event => {
      this.select(slot, session.thread.getId());
      // Raw lifecycle events include the handle before delayed plugin snapshots arrive.
      this.observe(event);
      logFailureOf(event);
      if (event.type === stateChanged) {
        const view = slot.threadKey && this.threads.get(slot.threadKey);
        if (!event.payload.state.error) slot.localError = undefined;
        else if (view && (event.streamId !== view.streamId || (view.handleId && event.handleId !== view.handleId)))
          slot.localError = event.payload.state.error;
        this.publish(slot);
        if (session.isDisposed()) this.remove(session);
      }
    });
  }
  remove(session: Session): void {
    const slot = this.sessions.get(session);
    if (!slot) return;
    for (const close of slot.listeners.values()) close();
    slot.detach();
    this.sessions.delete(session);
    this.select(slot, null);
  }
  hasSubscribers(session: Session): boolean { return (this.sessions.get(session)?.listeners.size ?? 0) > 0; }
  snapshot(controllerId: string, session: Session): RuntimeState {
    const own = session.state.get();
    const id = session.thread.getId();
    const view = id && this.threads.get(this.key(controllerId, id));
    if (view && view.deleted) throw new BeavoryServerError(THREAD_UNAVAILABLE.code, THREAD_UNAVAILABLE.message);
    if (!view || !view.state) return own;
    const shared = { ...view.state, queuedInputs: own.queuedInputs };
    if (!this.sessions.get(session)?.localError) return shared;
    // This Session's own execution failed outside the Thread's run: report its outcome, as core's state does, over the shared messages.
    const { status, interrupt, error, streamId, usage, reason } = own;
    return { ...shared, status, interrupt, error, streamId, usage, reason };
  }
  private publish(slot: SessionView): void {
    if (!slot.listeners.size) return;
    let state: RuntimeState;
    try { state = this.snapshot(slot.controllerId, slot.session); }
    catch (error) { state = { ...slot.session.state.get(), status: "failed", error: errorInfo(error) }; }
    const event = new EventEnvelope(stateChanged, { state }, {
      controllerId: slot.controllerId, agentId: slot.session.agent.id, sessionId: slot.session.id,
      threadId: slot.session.thread.getId() ?? undefined, scope: slot.session.scope(), sequence: ++this.sequence,
    });
    for (const listener of slot.listeners.keys()) listener(event);
  }
  subscribe(controllerId: string, session: Session, callback: (event: StateEvent) => void, close: () => void = () => { }): () => void {
    this.attach(controllerId, session);
    const slot = this.sessions.get(session)!;
    slot.listeners.set(callback, close);
    return () => { slot.listeners.delete(callback); };
  }
  async getSnapshot(controllerId: string, session: Session): Promise<RuntimeState> {
    this.attach(controllerId, session);
    const id = session.thread.getId();
    if (id) {
      const handle = await session.thread.get(id);
      if (session.thread.getId() !== id) return this.getSnapshot(controllerId, session);
      if (!handle) throw new BeavoryServerError(THREAD_UNAVAILABLE.code, THREAD_UNAVAILABLE.message);
      handle.dispose();
    }
    return this.snapshot(controllerId, session);
  }
  private select(slot: SessionView, threadId: string | null): void {
    const key = threadId === null ? undefined : this.key(slot.controllerId, threadId);
    const previous = slot.threadKey;
    if (key === previous) return;
    slot.threadKey = key;
    if (previous !== undefined) {
      const viewers = this.viewers.get(previous)!;
      viewers.delete(slot);
      if (!viewers.size) this.viewers.delete(previous);
      this.prune(previous);
    }
    if (key !== undefined) {
      const viewers = this.viewers.get(key) ?? new Set<SessionView>();
      viewers.add(slot);
      this.viewers.set(key, viewers);
    }
  }
  private prune(key: string): void {
    if (!this.viewers.has(key) && !this.threads.get(key)?.active) this.threads.delete(key);
  }
  close(): void {
    this.closed = true;
    for (const slot of this.sessions.values()) {
      for (const close of slot.listeners.values()) close();
      slot.detach();
    }
    this.sessions.clear(); this.viewers.clear(); this.threads.clear();
  }
}
