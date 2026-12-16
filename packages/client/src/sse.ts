import { CLIENT_ERROR_CODE, TessarClientError } from "./errors.js";
import { MIME, HEADER, isErrorInfo, isObject } from "./transport.js";
import type { GraphStreamEvent, StateEvent } from "./types.js";

const STATE_CHANGED = "state.changed";
const ABORT_EVENT = "abort";
const SSE_FIELD = { EVENT: "event", DATA: "data" } as const;
const MAX_SSE_EVENT_CHARS = 64 * 1024 * 1024;
const GRAPH_EVENT = {
  RUN_START: "run.start", STEP_START: "step.start", NODE_EVENT: "node.event", NODE_END: "node.end",
  STEP_END: "step.end", SUSPENDED: "graph.suspended", COMPLETED: "graph.completed", FAILED: "graph.failed",
} as const;
const GRAPH_RESULT_STATUS = { SUSPENDED: "suspended", COMPLETED: "completed" } as const;
export interface StateStream extends AsyncIterable<StateEvent> { }
export interface GraphEventStream extends AsyncIterable<GraphStreamEvent> { }
/** Turns one SSE event into a value, or `undefined` to skip it. */
type Parse<T> = (event: string, data: string) => T | undefined;

export function stateStream(response: Response, signal?: AbortSignal): Promise<StateStream> {
  return open(response, signal, (event, data) => event === STATE_CHANGED ? parseEvent(data) : undefined);
}

/** Every SSE event of a graph stream is a graph event named by its own `type`. */
export function graphEventStream(response: Response, signal?: AbortSignal): Promise<GraphEventStream> {
  return open(response, signal, (event, data) => {
    const value = parseJson(data);
    if (!isObject(value) || value.type !== event || !validGraphEvent(value))
      throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_RESPONSE, "Invalid graph event");
    return value as GraphStreamEvent;
  });
}

function validGraphEvent(value: Record<string, unknown>): boolean {
  switch (value.type) {
    case GRAPH_EVENT.RUN_START:
      return typeof value.graphId === "string" && typeof value.runId === "string";
    case GRAPH_EVENT.STEP_START:
      return Number.isInteger(value.step) && strings(value.nodes);
    case GRAPH_EVENT.NODE_EVENT:
      return Number.isInteger(value.step) && typeof value.node === "string" && Object.hasOwn(value, "data");
    case GRAPH_EVENT.NODE_END:
      return Number.isInteger(value.step) && typeof value.node === "string" && isObject(value.update);
    case GRAPH_EVENT.STEP_END:
      return Number.isInteger(value.step) && isObject(value.state);
    case GRAPH_EVENT.FAILED:
      return isErrorInfo(value.error);
    case GRAPH_EVENT.SUSPENDED:
    case GRAPH_EVENT.COMPLETED: {
      const { result } = value;
      if (!isObject(result) || !isObject(result.state) || !Array.isArray(result.steps) ||
        !result.steps.every(step => isObject(step) && Number.isInteger(step.index) && strings(step.nodes) &&
          isObject(step.state) && isObject(step.updates) && Object.values(step.updates).every(isObject))) return false;
      if (value.type === GRAPH_EVENT.COMPLETED) return result.status === GRAPH_RESULT_STATUS.COMPLETED;
      return result.status === GRAPH_RESULT_STATUS.SUSPENDED && Array.isArray(result.interrupts) &&
        result.interrupts.every(interrupt => isObject(interrupt) && typeof interrupt.id === "string" &&
          typeof interrupt.node === "string" && Object.hasOwn(interrupt, "payload") &&
          isObject(interrupt.interruption) && typeof interrupt.interruption.id === "string" &&
          Number.isInteger(interrupt.interruption.version));
    }
    default: return false;
  }
}

function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

async function open<T>(response: Response, signal: AbortSignal | undefined, parse: Parse<T>): Promise<AsyncIterable<T>> {
  if (response.headers.get(HEADER.CONTENT_TYPE)?.split(";")[0]?.trim().toLowerCase() !== MIME.SSE || !response.body) {
    await response.body?.cancel();
    throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_RESPONSE, "Expected an SSE response body");
  }
  return new StreamReader(response.body.getReader(), parse, signal);
}

class StreamReader<T> implements AsyncIterable<T> {
  private consumed = false;
  private cleanup?: Promise<void>;
  private readonly iterator: AsyncGenerator<T>;
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>, private readonly parse: Parse<T>, private readonly signal?: AbortSignal) {
    this.iterator = this.decode();
    if (signal?.aborted) this.abort();
    else signal?.addEventListener(ABORT_EVENT, this.abort, { once: true });
  }
  private readonly abort = (): void => { void this.stop(); };
  private stop(): Promise<void> {
    return this.cleanup ??= (async () => {
      this.signal?.removeEventListener(ABORT_EVENT, this.abort);
      try { await this.reader.cancel(); } catch { /* Preserve the read/fetch failure, not a cleanup error. */ }
      finally { this.reader.releaseLock(); }
    })();
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    if (this.consumed) throw new TessarClientError(CLIENT_ERROR_CODE.CONSUMER_ALREADY_ATTACHED, "Stream already has a consumer");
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
          throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_RESPONSE, "SSE event exceeds the buffer limit");
        if (done) return;
      }
    } finally { await this.stop(); }
  }
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); }
  catch (cause) { throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_RESPONSE, "Invalid SSE JSON", { cause }); }
}

function parseEvent(text: string): StateEvent {
  const value = parseJson(text);
  if (!isObject(value) || value.type !== STATE_CHANGED || typeof value.timestamp !== "string" ||
    !isObject(value.payload) || !isObject(value.payload.state) ||
    typeof value.payload.state.status !== "string" || !Array.isArray(value.payload.state.messages) ||
    !Array.isArray(value.payload.state.tools) || typeof value.payload.state.queuedInputs !== "number")
    throw new TessarClientError(CLIENT_ERROR_CODE.INVALID_RESPONSE, "Invalid state event envelope");
  return value as StateEvent;
}
