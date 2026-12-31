import { stateChanged, type EventEnvelope, type RuntimeState } from "@beavory/core";
import type { ErrorView } from "./error-view.js";

export type StateEvent = EventEnvelope<{ state: RuntimeState }>;
export type StateSubscription = (push: (event: StateEvent) => void, end: () => void) => () => void;
export const SSE_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache" } as const;
const encoder = new TextEncoder();
// A comment line keeps idle connections open through proxies; SSE clients ignore it.
const SSE_KEEP_ALIVE_MS = 15_000;
const KEEP_ALIVE = ": keep-alive\n\n";

export class LatestStateWriter {
  private pending?: StateEvent;
  private writing = false;
  private ending = false;
  private stopped = false;
  private resolve!: () => void;
  readonly done = new Promise<void>(resolve => { this.resolve = resolve; });
  constructor(private readonly write: (event: StateEvent) => Promise<void>) { }
  push(event: StateEvent): void {
    if (this.stopped || this.ending) return;
    this.pending = event;
    void this.flush();
  }
  end(): void { this.ending = true; void this.flush(); }
  cancel(): void { this.stopped = true; this.pending = undefined; this.resolve(); }
  private async flush(): Promise<void> {
    if (this.writing || this.stopped) return;
    this.writing = true;
    try {
      while (this.pending && !this.stopped) {
        const event = this.pending;
        this.pending = undefined;
        await this.write(event);
      }
      if (this.ending) this.cancel();
    } catch { this.cancel(); }
    finally { this.writing = false; }
  }
}

export interface WireEvent { type: string;[key: string]: unknown }
export type EventSubscription = (push: (event: WireEvent) => void, end: () => void) => () => void;

/** Writes every event in push order; the ordered counterpart of LatestStateWriter. */
export class EventQueueWriter {
  // shortcut: unbounded per viewer, upgrade to a bounded queue if graphs emit high-volume node.progress streams.
  private readonly queue: WireEvent[] = [];
  private writing = false;
  private ending = false;
  private stopped = false;
  private resolve!: () => void;
  readonly done = new Promise<void>(resolve => { this.resolve = resolve; });
  constructor(private readonly write: (event: WireEvent) => Promise<void>) { }
  push(event: WireEvent): void {
    if (this.stopped || this.ending) return;
    this.queue.push(event);
    void this.flush();
  }
  end(): void { this.ending = true; void this.flush(); }
  cancel(): void { this.stopped = true; this.queue.length = 0; this.resolve(); }
  private async flush(): Promise<void> {
    if (this.writing || this.stopped) return;
    this.writing = true;
    try {
      while (this.queue.length && !this.stopped) await this.write(this.queue.shift()!);
      if (this.ending) this.cancel();
    } catch { this.cancel(); }
    finally { this.writing = false; }
  }
}

interface Writer<E> { push(event: E): void; end(): void; cancel(): void; readonly done: Promise<void> }

export class SseTransport {
  private readonly connections = new Set<() => void>();
  private closed = false;
  constructor(private readonly errors: ErrorView) { }
  open(subscribe: StateSubscription, disconnect?: () => void): ReadableStream<Uint8Array> {
    return this.connect(subscribe, disconnect, write => new LatestStateWriter(event =>
      write(stateChanged, JSON.stringify({ ...event, payload: { state: this.errors.result(event.payload.state) } }))));
  }
  /** Every event is sent in order, as `event: <type>` with the event itself as JSON data. */
  openEvents(subscribe: EventSubscription, disconnect?: () => void): ReadableStream<Uint8Array> {
    // No viewer will read a closed transport: detach at once so the producer drops events instead of buffering them.
    if (this.closed) subscribe(() => { }, () => { })();
    // An event that is not JSON throws here, and the writer ends this viewer's stream.
    return this.connect(subscribe, disconnect, write => new EventQueueWriter(event => write(event.type, JSON.stringify(event))));
  }
  private connect<E>(
    subscribe: (push: (event: E) => void, end: () => void) => () => void,
    disconnect: (() => void) | undefined,
    writer: (write: (type: string, data: string) => Promise<void>) => Writer<E>,
  ): ReadableStream<Uint8Array> {
    if (this.closed) return new ReadableStream({ start(stream) { stream.close(); } });
    let controller!: TransformStreamDefaultController<Uint8Array>;
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
      start(stream) { controller = stream; },
    });
    const sink = writable.getWriter();
    let sequence = 0;
    const events = writer(async (type, data) => {
      await sink.write(encoder.encode(`event: ${type}\ndata: ${data}\nid: ${++sequence}\n\n`));
    });
    const terminate = () => { events.cancel(); controller.terminate(); };
    const stop = () => { terminate(); disconnect?.(); };
    this.connections.add(stop);
    void sink.closed.catch(() => events.cancel());
    let unsubscribe: (() => void) | undefined;
    try { unsubscribe = subscribe(event => events.push(event), () => events.end()); }
    catch (error) { this.connections.delete(stop); terminate(); throw error; }
    // A failed write ends the stream through sink.closed, so its rejection is ignored here.
    // Only an idle connection needs one: a viewer that has not read the last write is not idle.
    const keepAlive = setInterval(() => {
      if ((sink.desiredSize ?? 0) > 0) sink.write(encoder.encode(KEEP_ALIVE)).catch(() => { });
    }, SSE_KEEP_ALIVE_MS);
    keepAlive.unref?.();
    void events.done.then(async () => {
      clearInterval(keepAlive);
      this.connections.delete(stop);
      unsubscribe();
      await sink.close().catch(() => { });
    }).catch(error => console.error(error));
    return readable;
  }
  close(): void { this.closed = true; for (const stop of this.connections) stop(); this.connections.clear(); }
}
