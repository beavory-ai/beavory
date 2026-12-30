import type { z } from "zod";
import { CLIENT_ERROR_CODE, BeavoryClientError } from "./errors.js";
import { parseOutput } from "./output.js";
import { ABORT_EVENT, MIME, HEADER, isErrorInfo, isObject } from "./transport.js";
import type { GraphStreamEvent, StateEvent } from "./types.js";
import type { JsonValue } from "./wire.js";
import type { AgentTypes, GraphTypes, UntypedAgent, UntypedGraph } from "./register.js";

const STATE_CHANGED = "state.changed";
const SSE_FIELD = { EVENT: "event", DATA: "data" } as const;
const MAX_SSE_EVENT_CHARS = 64 * 1024 * 1024;
const GRAPH_EVENT = {
  STARTED: "graph.started", STEP_START: "step.start", NODE_PROGRESS: "node.progress", NODE_AGENT: "node.agent", NODE_END: "node.end",
  STEP_END: "step.end", SUSPENDED: "graph.suspended", END: "graph.end",
} as const;
const GRAPH_OUTCOME_STATUS = { SUSPENDED: "suspended", COMPLETED: "completed", STOPPED: "stopped", FAILED: "failed", CANCELLED: "cancelled" } as const;
const ENDED_STATUSES: readonly unknown[] = [GRAPH_OUTCOME_STATUS.COMPLETED, GRAPH_OUTCOME_STATUS.STOPPED, GRAPH_OUTCOME_STATUS.FAILED, GRAPH_OUTCOME_STATUS.CANCELLED];
/** An execution's or Session's state events, with the ids the server sent as headers before the first event; `Output` types a completed call's output. */
export interface StateStream<A extends AgentTypes = UntypedAgent, Output = JsonValue> extends AsyncIterable<StateEvent<A, Output>> {
  /** The execution's stream id; `null` on a Session state stream. */
  readonly id: string | null;
  readonly threadId: string | null;
  /** Aborts the execution (on a Session state stream, the Session), then closes the stream. */
  abort(reason?: string): Promise<void>;
}
export interface StateStreamControl {
  /** Used when the response names no stream id, such as a continuation whose id the caller already knows. */
  id?: string | null;
  abort(id: string | null, reason?: string): Promise<void>;
  /** Called once when the stream closes. */
  closed?(): void;
  /** The call's outputSchema, which parses the output of a completed state. */
  outputSchema?: z.ZodType;
}
export interface GraphEventStream<G extends GraphTypes = UntypedGraph> extends AsyncIterable<GraphStreamEvent<G>> { }
export interface GraphEventStreamControl {
  /** The run id the call sent; used when the response names none, as when a browser's CORS setup hides the header. */
  runId: string;
  /** Called once when the stream closes. */
  closed?(): void;
}
/** Turns one SSE event into a value, or `undefined` to skip it. */
type Parse<T> = (event: string, data: string) => T | undefined;

/** `A` types the events as the server's registered Agent sends them; the reader checks only their envelope. */
export async function stateStream<A extends AgentTypes = UntypedAgent, Output = JsonValue>(response: Response, signal: AbortSignal | undefined, control: StateStreamControl): Promise<StateStream<A, Output>> {
  const body = await sseBody(response);
  let id: string | null, threadId: string | null;
  try { [id, threadId] = [idHeader(response, HEADER.STREAM_ID) ?? control.id ?? null, idHeader(response, HEADER.THREAD_ID)]; }
  catch (error) { await body.cancel(); throw error; }
  return new StateReader(body.getReader(), signal, id, threadId, control) as StateStream<A, Output>;
}

/** Ids are sent percent-encoded, so any id fits in a header. */
function idHeader(response: Response, name: string): string | null {
  const value = response.headers.get(name);
  if (value === null) return null;
  try { return decodeURIComponent(value); }
  catch (cause) { throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_RESPONSE, "Invalid " + name + " header", { cause }); }
}

/** Every SSE event of a graph stream is a graph event named by its own `type`; the run's id comes from a header. */
export async function graphEventStream<G extends GraphTypes = UntypedGraph>(response: Response, signal: AbortSignal | undefined, control: GraphEventStreamControl): Promise<GraphEventStream<G> & { readonly runId: string }> {
  const body = await sseBody(response);
  let runId: string;
  try { runId = idHeader(response, HEADER.RUN_ID) ?? control.runId; }
  catch (error) { await body.cancel(); throw error; }
  return new GraphReader(body.getReader(), signal, runId, control.closed) as GraphEventStream<G> & { readonly runId: string };
}
function parseGraphEvent(event: string, data: string): GraphStreamEvent {
  const value = parseJson(data);
  if (!isObject(value) || value.type !== event || !validGraphEvent(value))
    throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_RESPONSE, "Invalid graph event");
  return value as GraphStreamEvent;
}

function validGraphEvent(value: Record<string, unknown>): boolean {
  switch (value.type) {
    case GRAPH_EVENT.STARTED:
      return typeof value.graphId === "string" && typeof value.runId === "string" && typeof value.startedAt === "string";
    case GRAPH_EVENT.STEP_START:
      return Number.isInteger(value.step) && strings(value.nodes);
    case GRAPH_EVENT.NODE_PROGRESS:
      return Number.isInteger(value.step) && typeof value.node === "string" && Object.hasOwn(value, "progress");
    case GRAPH_EVENT.NODE_AGENT:
      return Number.isInteger(value.step) && typeof value.node === "string" && isObject(value.agent) && typeof value.agent.streamId === "string" &&
        Array.isArray(value.agent.records) && Array.isArray(value.agent.messages);
    case GRAPH_EVENT.NODE_END:
      return Number.isInteger(value.step) && typeof value.node === "string" && isObject(value.update);
    case GRAPH_EVENT.STEP_END:
      return Number.isInteger(value.step) && isObject(value.state);
    case GRAPH_EVENT.SUSPENDED:
      return validOutcome(value.outcome) && value.outcome.status === GRAPH_OUTCOME_STATUS.SUSPENDED;
    case GRAPH_EVENT.END:
      return validOutcome(value.outcome) && ENDED_STATUSES.includes(value.outcome.status);
    default: return false;
  }
}

function validOutcome(value: unknown): value is Record<string, unknown> {
  return isObject(value) && typeof value.graphId === "string" && typeof value.runId === "string" && isObject(value.state) &&
    (value.reason === null || typeof value.reason === "string") &&
    Array.isArray(value.interrupts) && (value.error === null || isErrorInfo(value.error)) && typeof value.startedAt === "string";
}

function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

async function sseBody(response: Response): Promise<ReadableStream<Uint8Array>> {
  if (response.headers.get(HEADER.CONTENT_TYPE)?.split(";")[0]?.trim().toLowerCase() !== MIME.SSE || !response.body) {
    await response.body?.cancel();
    throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_RESPONSE, "Expected an SSE response body");
  }
  return response.body;
}

class StreamReader<T> implements AsyncIterable<T> {
  private consumed = false;
  private cleanup?: Promise<void>;
  private readonly iterator: AsyncGenerator<T>;
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>, private readonly parse: Parse<T>, private readonly signal?: AbortSignal,
    private readonly closed?: () => void) {
    this.iterator = this.decode();
    if (signal?.aborted) this.onAbort();
    else signal?.addEventListener(ABORT_EVENT, this.onAbort, { once: true });
  }
  private readonly onAbort = (): void => { void this.stop(); };
  protected stop(): Promise<void> {
    return this.cleanup ??= (async () => {
      this.signal?.removeEventListener(ABORT_EVENT, this.onAbort);
      this.closed?.();
      try { await this.reader.cancel(); } catch { /* Preserve the read/fetch failure, not a cleanup error. */ }
      finally { this.reader.releaseLock(); }
    })();
  }
  /** Closes the stream; a pending or later `next()` ends. */
  protected async close(): Promise<void> {
    await this.stop();
    await this.iterator.return(undefined);
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    if (this.consumed) throw new BeavoryClientError(CLIENT_ERROR_CODE.CONSUMER_ALREADY_ATTACHED, "Stream already has a consumer");
    this.consumed = true;
    return {
      next: async () => {
        this.signal?.throwIfAborted();
        return this.iterator.next();
      },
      return: async () => {
        await this.stop();
        return this.iterator.return(undefined);
      },
    };
  }
  private async *decode(): AsyncGenerator<T> {
    const decoder = new TextDecoder();
    const lineBreak = /\r\n?|\n/g;
    let buffer = "", event = "", data: string[] = [], dataChars = 0, skipLF = false;
    try {
      while (true) {
        this.signal?.throwIfAborted();
        const { value, done } = await this.reader.read();
        this.signal?.throwIfAborted();
        let text = done ? decoder.decode() : decoder.decode(value, { stream: true });
        // A CR that ended the previous chunk already ended its line; skip the LF of a split CRLF.
        if (skipLF && text) { skipLF = false; if (text[0] === "\n") text = text.slice(1); }
        // The carried-over partial line has no line break: scan only the new text.
        lineBreak.lastIndex = buffer.length;
        buffer += text;
        let start = 0;
        for (let match = lineBreak.exec(buffer); match; match = lineBreak.exec(buffer)) {
          const line = buffer.slice(start, match.index);
          start = lineBreak.lastIndex;
          skipLF = match[0] === "\r" && start === buffer.length;
          if (!line) {
            const value = data.length ? this.parse(event, data.join("\n")) : undefined;
            if (value !== undefined) yield value;
            event = ""; data = []; dataChars = 0;
          } else if (!line.startsWith(":")) {
            const colon = line.indexOf(":");
            const field = colon < 0 ? line : line.slice(0, colon);
            let content = colon < 0 ? "" : line.slice(colon + 1);
            if (content.startsWith(" ")) content = content.slice(1);
            if (field === SSE_FIELD.EVENT) event = content;
            else if (field === SSE_FIELD.DATA) { data.push(content); dataChars += content.length; }
          }
        }
        buffer = buffer.slice(start);
        if (buffer.length + dataChars > MAX_SSE_EVENT_CHARS)
          throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_RESPONSE, "SSE event exceeds the buffer limit");
        if (done) return;
      }
    } finally { await this.stop(); }
  }
}

class StateReader extends StreamReader<StateEvent> implements StateStream {
  constructor(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal | undefined,
    readonly id: string | null, readonly threadId: string | null, private readonly control: StateStreamControl) {
    super(reader, (event, data) => event === STATE_CHANGED ? parseEvent(data, control.outputSchema) : undefined, signal, control.closed);
  }
  async abort(reason?: string): Promise<void> {
    // Called outside the try: a stream with nothing to abort throws and stays open.
    const aborting = this.control.abort(this.id, reason);
    try { await aborting; }
    finally { await this.close(); }
  }
}

class GraphReader extends StreamReader<GraphStreamEvent> {
  constructor(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal | undefined, readonly runId: string, closed?: () => void) {
    super(reader, parseGraphEvent, signal, closed);
  }
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); }
  catch (cause) { throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_RESPONSE, "Invalid SSE JSON", { cause }); }
}

function parseEvent(text: string, outputSchema: z.ZodType | undefined): StateEvent {
  const value = parseJson(text);
  if (!isObject(value) || value.type !== STATE_CHANGED || typeof value.timestamp !== "string" ||
    !isObject(value.payload) || !isObject(value.payload.state) ||
    typeof value.payload.state.status !== "string" || !Array.isArray(value.payload.state.messages) ||
    !Array.isArray(value.payload.state.tools) || typeof value.payload.state.queuedInputs !== "number")
    throw new BeavoryClientError(CLIENT_ERROR_CODE.INVALID_RESPONSE, "Invalid state event envelope");
  const event = value as StateEvent, { state } = event.payload;
  if (!outputSchema) return event;
  return { ...event, payload: { ...event.payload, state: { ...state, output: parseOutput(outputSchema, state.status, state.output) } } };
}
