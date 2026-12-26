import { stream as streamEvents, input as inputEvents, model as modelEvents, text as textEvents, reasoning as reasoningEvents, tool as toolEvents, message as messageEvents } from "./events/type.js";
import type { ErrorInfo } from "./errors.js";
import { immutable, type JsonObject, type JsonValue } from "./helpers/json.js";
import { freezeSnapshot, isProven, jsonSnapshots, proveSnapshot } from "./helpers/json-snapshot.js";
import { parsePartialJson } from "./helpers/partial-json.js";
import type { ContentPart } from "./messages/parts.js";
import type { MessageData } from "./messages/message.js";
export type RuntimePart = {
  readonly partId: string;
  readonly partIndex: number;
  readonly status: "streaming" | "completed" | "interrupted";
} & (
    | {
      [K in "text" | "reasoning"]: { readonly type: K; readonly text: string };
    }["text" | "reasoning"]
    | {
      readonly type: "tool-call";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly arguments?: JsonObject;
    }
  );
export type RuntimeDraft = Omit<MessageData, "content"> & {
  readonly content: readonly RuntimePart[];
};
export type RuntimeMessage = Omit<MessageData, "content"> & {
  readonly content: readonly (ContentPart | RuntimePart)[];
};
import { OUTPUT_WRAPPER_KEY, STRUCTURED_OUTPUT, type InterruptRecord, type StructuredOutputMode } from "./state/schema.js";
import type { StreamStatus, ToolExecutionRecord, ToolExecutionStatus } from "./trace/records.js";
import type { StreamEvent } from "./events/definition.js";
import type { StreamOutcome } from "./events/type.js";
import { addAttemptUsage, aggregateUsage, normalizeUsage, type ModelUsage, type UsageSummary } from "./trace/usage.js";

/** What an attempt counts before it reports usage, as its record starts. */
const NO_USAGE = normalizeUsage({});

/** `Output` types the tool's validated output once state records it. */
export interface StateTool<Name = string, Progress = JsonValue, Output = JsonValue> {
  readonly id: string;
  readonly toolCallId: string;
  readonly toolName: Name;
  readonly arguments: JsonObject;
  readonly status: ToolExecutionStatus;
  readonly progress: Progress | null;
  readonly result: MessageData | null;
  readonly output: Output | null;
  readonly error: ErrorInfo | null;
}

/**
 * The partial structured output while the answer streams, for a schema input `T`: the model's JSON parsed so far,
 * not validated or transformed. Object keys may be missing at any depth and arrays may lack items; a string may be
 * cut short, so string literals (enum values) widen to `string`.
 */
export type PartialOutput<T> = T extends string
  ? string
  : T extends readonly (infer E)[]
  ? PartialOutput<E>[]
  : T extends object
  ? { [K in keyof T]?: PartialOutput<T[K]> }
  : T;

/** An immutable rendering snapshot, separate from durable checkpoint state; `Output` types the structured output. */
export interface RuntimeState<Output = JsonValue, Tool = StateTool, Interrupt = InterruptRecord> {
  readonly status: StreamStatus | "idle" | "closed";
  readonly threadId: string | null;
  readonly streamId: string | null;
  /** Committed messages and the current draft, in conversation order. */
  readonly messages: readonly RuntimeMessage[];
  readonly currentMessage: RuntimeDraft | null;
  readonly tools: readonly Tool[];
  readonly interrupt: Interrupt | null;
  /** With an outputSchema: the partial value of the answer while it streams (not validated, reset at each model call), then the validated output when the execution completes; null otherwise. */
  readonly output: Output | null;
  /** Cumulative for the current execution, updated after each model call. */
  readonly usage: UsageSummary;
  /** Set when the execution ends or suspends. */
  readonly reason: string | null;
  readonly queuedInputs: number;
  readonly error: ErrorInfo | null;
}

/**
 * Status to show after `stream.error`. A stream left `pending` or `running` in storage stopped
 * here with an unknown outcome, so it reads `interrupted` (recover or abort it), not running.
 */
export function statusAfterError(persisted: StreamStatus | null): StreamStatus {
  if (persisted === null) return "failed";
  return persisted === "pending" || persisted === "running"
    ? "interrupted"
    : persisted;
}
function stateTool(record: ToolExecutionRecord): StateTool {
  return {
    id: record.id,
    toolCallId: record.toolCallId,
    toolName: record.toolName,
    arguments: record.arguments,
    status: record.status,
    progress: null,
    result: record.result,
    output: record.output,
    error: record.error,
  };
}

/** @internal The Stream's tool runs in the order the model called them; storage returns records in no such order. */
export function stateTools(records: readonly ToolExecutionRecord[], streamId: string, messages: readonly MessageData[]): StateTool[] {
  const order = new Map<string, number>();
  for (const message of messages)
    for (const part of message.content)
      if (part.type === "tool-call") order.set(part.toolCallId, order.size);
  const position = (tool: StateTool) => order.get(tool.toolCallId) ?? -1;
  return records.filter((record) => record.streamId === streamId).map(stateTool).sort((a, b) => position(a) - position(b));
}

function draftText(draft: RuntimeDraft): string {
  return draft.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** Reuse proven JSON snapshots by reference; copy anything else. */
function owned<T>(value: T): Readonly<T> {
  return value !== null && typeof value === "object" && jsonSnapshots.has(value)
    ? value
    : immutable(value);
}

/** @internal Shared projection for standalone streams and Session snapshots. */
export class StateView {
  private value: RuntimeState = immutable({
    status: "idle",
    threadId: null,
    streamId: null,
    messages: [],
    currentMessage: null,
    tools: [],
    interrupt: null,
    output: null,
    usage: aggregateUsage([]),
    reason: null,
    queuedInputs: 0,
    error: null,
  });
  /** Usage before the first attempt seen here, and each attempt's latest usage since, as `updateUsage` counts them. */
  private usageBase: UsageSummary | undefined;
  private readonly attemptUsage = new Map<string, ModelUsage>();
  /** The current execution's structured output mode (null without an outputSchema), from `stream.started`/`stream.resumed`. */
  private structuredOutput: StructuredOutputMode | null = null;
  private attemptUsed(attemptId: string, usage: ModelUsage): UsageSummary {
    this.usageBase ??= this.value.usage;
    this.attemptUsage.set(attemptId, usage);
    let total = this.usageBase;
    for (const value of this.attemptUsage.values()) total = addAttemptUsage(total, value);
    return total;
  }
  private partialOutput(text: string): JsonValue | null {
    const partial = parsePartialJson(text);
    if (partial === undefined) return this.value.output;
    if (this.structuredOutput !== STRUCTURED_OUTPUT.WRAPPED) return partial;
    const inner = (partial as Record<string, JsonValue> | null)?.[OUTPUT_WRAPPER_KEY];
    return inner === undefined ? this.value.output : inner;
  }
  get(): RuntimeState {
    return this.value;
  }
  update(patch: Partial<RuntimeState>): RuntimeState {
    if (!jsonSnapshots.has(this.value))
      return (this.value = immutable({ ...this.value, ...patch }));
    const next: Record<string, unknown> = { ...this.value, ...patch };
    let proven = true;
    for (const key of Object.keys(patch)) {
      next[key] = owned(next[key]);
      proven &&= isProven(next[key]);
    }
    return (this.value = (proven ? proveSnapshot(next) : freezeSnapshot(next, true)) as unknown as RuntimeState);
  }
  private upsert(
    message: MessageData | RuntimeMessage,
  ): readonly RuntimeMessage[] {
    message = owned(message);
    const messages = this.value.messages.slice();
    let found = false;
    for (let index = 0; index < messages.length; index++)
      if (messages[index]!.id === message.id) {
        messages[index] = message;
        found = true;
      }
    if (!found) messages.push(message);
    return isProven(this.value.messages) && isProven(message) ? proveSnapshot(messages) : freezeSnapshot(messages, true);
  }
  /** Ends this execution's usage tracking and returns the outcome's fields, which replace the running values. */
  private endExecution(payload: StreamOutcome): Partial<RuntimeState> {
    this.usageBase = undefined;
    this.attemptUsage.clear();
    const { status, threadId, streamId, reason, output, usage, interrupt, error } = payload;
    // The outcome also lists tools that never started, such as a denied one; only the view knows the last progress.
    const progress = new Map(this.value.tools.map((tool) => [tool.id, tool.progress]));
    const tools = payload.tools.map((tool) => ({ ...tool, progress: progress.get(tool.id) ?? null }));
    return { status, threadId, streamId, reason, tools, output, usage, interrupt, error };
  }
  consume(event: StreamEvent): RuntimeState | null {
    switch (event.type) {
      case streamEvents.started:
      case streamEvents.resumed:
        this.structuredOutput = event.payload.structuredOutput;
        return this.update({ status: "running", interrupt: null, output: null, reason: null, error: null });
      case inputEvents.received: {
        let messages = this.value.messages;
        for (const message of event.payload.messages)
          if (!messages.some((value) => value.id === message.id))
            messages = [...messages, message];
        return this.update({ messages });
      }
      case modelEvents.start: {
        const usage = this.attemptUsed(event.payload.attemptId, NO_USAGE);
        if (event.payload.purpose === "auxiliary") return this.update({ usage });
        const draft = this.value.currentMessage;
        return this.update({
          usage,
          currentMessage: null,
          output: null,
          error: null,
          messages: draft ? this.value.messages.filter(
            (message) => message.id !== draft.id,
          ) : this.value.messages,
        });
      }
      case textEvents.start:
      case reasoningEvents.start:
      case toolEvents.call.start:
      case textEvents.delta:
      case reasoningEvents.delta:
      case textEvents.end:
      case reasoningEvents.end:
      case toolEvents.call.end: {
        if (event.payload.purpose === "auxiliary") return null;
        const payload = event.payload;
        let draft = this.value.currentMessage;
        if (!draft || draft.id !== payload.messageId)
          draft = {
            schemaVersion: 1,
            id: payload.messageId,
            role: "assistant",
            content: [],
          };
        const content = [...draft.content];
        const index = content.findIndex(
          (part) => part.partId === payload.partId,
        );
        const previous = index < 0 ? undefined : content[index];
        const identity = {
          partId: payload.partId,
          partIndex: payload.partIndex,
        };
        let part: RuntimePart;
        if (event.type === toolEvents.call.start) {
          part = {
            ...identity,
            type: "tool-call",
            status: "streaming",
            toolCallId: event.payload.toolCallId,
            toolName: event.payload.toolName,
          };
        } else if (event.type === toolEvents.call.end) {
          const value = event.payload;
          part = {
            ...identity,
            type: "tool-call",
            status: value.status,
            toolCallId: value.toolCallId,
            toolName: value.toolName,
            ...(value.status === "completed"
              ? { arguments: value.arguments }
              : {}),
          };
        } else {
          const value =
            event.payload as import("./models/contract.js").PartEvent<
              | "text.start"
              | "reasoning.start"
              | "text.delta"
              | "reasoning.delta"
              | "text.end"
              | "reasoning.end"
            >;
          part = {
            ...identity,
            type: event.type.startsWith("text.") ? "text" : "reasoning",
            status: "status" in value ? value.status : "streaming",
            text:
              "text" in value
                ? value.text
                : "delta" in value
                  ? (previous && "text" in previous ? previous.text : "") +
                  value.delta
                  : "",
          };
        }
        // Only the changed part is copied; unchanged parts stay shared frozen snapshots.
        // A streamed text's part ID equals its proven predecessor's, so three checks replace the walk; a handler or a plugin can have changed the rest.
        part = previous && isProven(previous) && part.status === "streaming" && "text" in part && typeof part.text === "string" && Number.isFinite(part.partIndex)
          ? proveSnapshot(part)
          : immutable(part);
        if (index < 0) content.push(part);
        else content[index] = part;
        draft = isProven(draft) && isProven(part)
          ? proveSnapshot({ ...draft, content: proveSnapshot(content) })
          : freezeSnapshot({ ...draft, content }, true);
        return this.update({
          currentMessage: draft,
          messages: this.upsert(draft),
          ...(this.structuredOutput !== null && event.type === textEvents.delta
            ? { output: this.partialOutput(draftText(draft)) }
            : {}),
        });
      }
      case messageEvents.committed: {
        const message = event.payload.message;
        if (message.role === "assistant") {
          const draft = this.value.currentMessage;
          this.update({
            messages: draft ? this.value.messages.filter(
              (value) => value.id !== draft.id,
            ) : this.value.messages,
            currentMessage: null,
          });
        }
        return this.update({ messages: this.upsert(message) });
      }
      case toolEvents.start: {
        const { toolExecutionId, toolCallId, toolName, arguments: args } = event.payload;
        const tool: StateTool = {
          id: toolExecutionId,
          toolCallId,
          toolName,
          arguments: args,
          status: "running",
          progress: null,
          result: null,
          output: null,
          error: null,
        };
        return this.update({
          tools: [
            ...this.value.tools.filter((value) => value.id !== tool.id),
            tool,
          ],
        });
      }
      case toolEvents.progress:
        return this.update({
          tools: this.value.tools.map((tool) =>
            tool.id === event.payload.toolExecutionId
              ? { ...tool, progress: event.payload.progress }
              : tool,
          ),
        });
      case toolEvents.end:
        return this.update({
          tools: this.value.tools.map((tool) =>
            tool.id === event.payload.toolExecutionId
              ? {
                ...tool,
                status: event.payload.status,
                result: event.payload.result,
                output: event.payload.output,
                ...(event.payload.error ? { error: event.payload.error } : {}),
              }
              : tool,
          ),
        });
      // Every attempt counts from its start; a later report or the response's usage replaces the earlier one.
      case modelEvents.usage:
        return this.update({ usage: this.attemptUsed(event.payload.attemptId, event.payload.usage) });
      case modelEvents.end: {
        const { attemptId, response } = event.payload;
        const usage = response.usage ?? this.attemptUsage.get(attemptId) ?? NO_USAGE;
        return this.update({ usage: this.attemptUsed(attemptId, usage) });
      }
      case modelEvents.error:
        if (event.payload.purpose === "auxiliary") return null;
        return this.update({ error: event.payload.error });
      case streamEvents.suspended:
        return this.update(this.endExecution(event.payload));
      case streamEvents.end: {
        let messages = this.value.messages;
        for (const message of event.payload.messages)
          if (!messages.some((value) => value.id === message.id))
            messages = [...messages, message];
        return this.update({ ...this.endExecution(event.payload), messages });
      }
      case streamEvents.error:
        return this.update({
          status: statusAfterError(event.payload.persistedStatus),
          error: event.payload.error,
          // A partial is never validated, so it does not outlive an execution that ended; a consumer error ends none.
          ...(event.payload.target === "consumer" ? {} : { output: null }),
        });
      default:
        return null;
    }
  }
}
