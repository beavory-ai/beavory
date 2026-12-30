import type { StreamOutcome } from "../events/type.js";
import { immutable } from "../helpers/json.js";
import { fail } from "../errors.js";
import { stateTools } from "../runtime-state.js";
import type { InterruptRecord } from "../state/schema.js";
import { STREAM_OUTCOME_STATUS, type StreamOutcomeStatus, type StreamStatus } from "../trace/records.js";
import type { ExecutionFrame } from "./frame.js";
import { finalText } from "./output.js";

const INVALID_TRANSITION = "InvalidTransition";
const OUTCOME_STATUSES: readonly string[] = Object.values(STREAM_OUTCOME_STATUS);
function isOutcomeStatus(status: StreamStatus): status is StreamStatus & StreamOutcomeStatus {
  return OUTCOME_STATUSES.includes(status);
}

/** The one place an outcome is built, from the stream record and checkpoint the frame holds. */
export function streamOutcome(
  frame: { stream: ExecutionFrame["stream"]; cp: Pick<ExecutionFrame["cp"], "threadId" | "state">; records: ExecutionFrame["records"] },
  interrupt: InterruptRecord | null,
  status: StreamStatus = frame.stream.status,
): StreamOutcome {
  const { stream } = frame;
  if (!isOutcomeStatus(status))
    fail(INVALID_TRANSITION, "A " + status + " stream has no outcome");
  const messages = frame.cp.state.messages.filter((message) =>
    stream.outputMessageIds.includes(message.id),
  );
  return immutable({
    threadId: frame.cp.threadId,
    streamId: stream.id,
    status,
    reason: stream.reason,
    startedAt: stream.startedAt,
    endedAt: stream.endedAt,
    messages,
    text: finalText(messages),
    tools: stateTools(
      [...frame.records.values()].flatMap((record) => (record.kind === "tool_executions" ? [record.data] : [])),
      stream.id,
      messages,
    ),
    output: status === STREAM_OUTCOME_STATUS.COMPLETED ? stream.output : null,
    usage: stream.directUsage,
    interrupt,
    error: stream.error,
  });
}
