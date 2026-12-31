import type { Instruction } from "../instructions/instruction.js";
import type { JsonObject } from "../helpers/json.js";
import type { MessageData } from "../messages/message.js";
import type { ExecutionOutput, RecordEntry } from "../state/schema.js";
import type { ExecutionContext, ExecutionFrame } from "./frame.js";

/**
 * Where a caller such as a graph node leaves its recorder on the signal it hands to an Agent. A shared symbol instead of
 * an export: it is not an API, and it still works when an application has two copies of core.
 */
const RECORDER = Symbol.for("beavory.agentRecorder");
const RECORDED_KINDS: ReadonlySet<RecordEntry["kind"]> = new Set(["streams", "turns", "model_attempts", "tool_executions"]);

/** What one step of an execution changed. */
export interface RecordedStep {
  streamId: string;
  agentId: string;
  /** A Controller stores this execution, so only its stream record is handed over. */
  stored: boolean;
  /** What every model call of the execution is given beside the messages; only in the first step. */
  request?: { instructions: Instruction; tools: string[]; modelOptions: JsonObject | null; output: ExecutionOutput | null };
  /** New or changed records, each whole. */
  records: RecordEntry[];
  /** New messages. */
  messages: MessageData[];
}

/** Each execution's messages at its last recorded step. */
const recorded = new WeakMap<ExecutionFrame, readonly MessageData[]>();

/** Hands the step that `versions` (each record as JSON) describes to the recorder of the call's signal, if it has one. */
export function recordStep(execution: ExecutionContext, frame: ExecutionFrame, before: ReadonlyMap<string, string>, versions: ReadonlyMap<string, string>): void {
  const record = (frame.request.signal as { [RECORDER]?: (step: RecordedStep) => void } | undefined)?.[RECORDER];
  if (!record) return;
  const known = recorded.get(frame), stored = execution.runtime.storesSteps !== false;
  const records = [...versions].flatMap(([key, version]) => {
    if (known && before.get(key) === version) return [];
    // A copy: producers change records in place.
    const entry = JSON.parse(version) as RecordEntry;
    if (!RECORDED_KINDS.has(entry.kind)) return [];
    return (entry.kind === "streams" ? entry.data.id === frame.stream.id : !stored && (entry.data as { streamId: string }).streamId === frame.stream.id) ? [entry] : [];
  });
  const { messages } = frame.cp.state, seen = new Set(known);
  recorded.set(frame, messages);
  const added = stored ? [] : messages.filter((message) => !seen.has(message)), position = frame.cp.execution;
  if (known && !records.length && !added.length) return;
  record({
    streamId: frame.stream.id, agentId: execution.agent.id, stored, records, messages: added,
    ...(known || stored ? {} : {
      request: {
        instructions: position?.baseInstructions ?? execution.agent.getInstructions(),
        tools: (position?.registryManifest ?? []).filter(({ kind, id }) => kind === "tool" && !position?.disabledTools?.includes(id)).map(({ id }) => id),
        modelOptions: position?.modelOptions ?? null, output: position?.output ?? null,
      },
    }),
  });
}
