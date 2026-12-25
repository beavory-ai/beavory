import {
  ready as readyHooks,
  shutdown as shutdownHooks,
  thread as threadHooks,
  stream as streamHooks,
  turn as turnHooks,
  model as modelHooks,
  tool as toolHooks,
  diagnostic as diagnosticHooks,
  session as sessionHooks,
  input as inputHooks,
  text,
  reasoning,
} from "@beavory/core";
import {
  type EventContext,
  type PayloadOf,
  type Plugin,
  type PluginContext,
} from "@beavory/core";
import { ConsoleTransport, type LogTransport } from "./transports.js";

export type LogLevel = "debug" | "info" | "warn" | "error";
export interface LoggerOptions {
  /** Minimum level sent to transports. Defaults to info. */
  level?: LogLevel;
  /** Defaults to a ConsoleTransport writing JSON to stderr. */
  transports?: readonly LogTransport[];
}
const DEFAULT_LEVEL: LogLevel = "info";
const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};
const DEBUG_EVENTS = new Set<string>([
  inputHooks.received,
  text.delta,
  reasoning.delta,
  toolHooks.progress,
  // Model requests carry the full instructions and history.
  modelHooks.start,
  modelHooks.usage,
]);
/** The events the logger subscribes to; each written entry's `type` is one of them. */
export const LOGGED_EVENTS = Object.freeze([
  readyHooks,
  threadHooks.started,
  threadHooks.forked,
  threadHooks.renamed,
  threadHooks.deleted,
  streamHooks.started,
  streamHooks.end,
  streamHooks.error,
  streamHooks.suspended,
  streamHooks.resumed,
  streamHooks.cancel,
  turnHooks.start,
  turnHooks.end,
  text.start,
  text.end,
  reasoning.start,
  reasoning.end,
  toolHooks.call.start,
  toolHooks.call.end,
  modelHooks.start,
  modelHooks.end,
  modelHooks.error,
  toolHooks.start,
  toolHooks.end,
  diagnosticHooks,
  sessionHooks.created,
  sessionHooks.model.changed,
  sessionHooks.thread.switched,
  sessionHooks.input.queued,
  sessionHooks.input.discarded,
  sessionHooks.closed,
  inputHooks.received,
  text.delta,
  reasoning.delta,
  toolHooks.progress,
  modelHooks.usage,
] as const);
type LoggedEvent = (typeof LOGGED_EVENTS)[number];
type LogEntries = {
  [N in LoggedEvent]: EventContext & {
    level: LogLevel;
    type: N;
    timestamp: string;
    payload: PayloadOf<N>;
  };
};
/** One logged event; narrowing on `type` types `payload`. */
export type LogEntry = LogEntries[LoggedEvent];

async function settle(
  actions: readonly (() => void | Promise<void>)[],
): Promise<void> {
  const results = await Promise.allSettled(
    actions.map(async (action) => action()),
  );
  const errors = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (errors.length)
    throw new AggregateError(errors, "Logger transport failed");
}

/** Structured logs with configurable severity and independently managed destinations. */
export class LoggerPlugin implements Plugin {
  readonly id = "logger";
  readonly #transports: readonly LogTransport[];
  readonly #level: LogLevel;

  constructor(options: LoggerOptions = {}) {
    this.#level = options.level ?? DEFAULT_LEVEL;
    if (!Object.hasOwn(LEVEL_RANK, this.#level))
      throw new Error("Invalid logger level");
    this.#transports = Object.freeze([
      ...(options.transports ?? [new ConsoleTransport()]),
    ]);
    if (
      this.#transports.some(
        (transport) =>
          !transport ||
          typeof transport.write !== "function" ||
          (transport.close !== undefined &&
            typeof transport.close !== "function"),
      )
    )
      throw new Error("Logger transports must implement LogTransport");
  }

  setup(beavory: PluginContext): void {
    const pending = new Set<Promise<void>>();
    // Session notifications can outlive the API call that emitted them.
    beavory.hook(shutdownHooks, async () => {
      while (pending.size) await Promise.allSettled(pending);
    });
    beavory.defer(() =>
      settle(this.#transports.map((transport) => () => transport.close?.())),
    );
    for (const name of LOGGED_EVENTS)
      beavory.hook(name, (event) => {
        const level: LogLevel =
          "error" in event.payload && event.payload.error
            ? "error"
            : event.type === streamHooks.suspended
              ? "warn"
              : DEBUG_EVENTS.has(event.type)
                ? "debug"
                : "info";
        if (LEVEL_RANK[level] < LEVEL_RANK[this.#level]) return;
        // TypeScript cannot correlate the event's type and payload across the union; the event carries both.
        const entry = Object.freeze({
          ...event,
          timestamp: event.timestamp,
          level,
        }) as LogEntry;
        const writing = settle(
          this.#transports.map((transport) => () => transport.write(entry)),
        );
        pending.add(writing);
        return writing.finally(() => pending.delete(writing));
      });
  }
}

export default new LoggerPlugin();
