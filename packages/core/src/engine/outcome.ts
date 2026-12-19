import type { StreamOutcome } from "../events/type.js";
import { immutable } from "../helpers/json.js";
import type { InterruptRecord } from "../state/schema.js";
import type { ExecutionFrame } from "./frame.js";

/** The one place an outcome is built, from the stream record and checkpoint the frame holds. */
export function streamOutcome(
  frame: ExecutionFrame,
  interrupt: InterruptRecord | null,
): StreamOutcome {
  const { stream } = frame;
  return immutable({
    threadId: frame.cp.threadId,
    streamId: stream.id,
    status: stream.status as StreamOutcome["status"],
    reason: stream.reason,
    startedAt: stream.startedAt,
    endedAt: stream.endedAt,
    messages: frame.cp.state.messages.filter((message) =>
      stream.outputMessageIds.includes(message.id),
    ),
    output: null,
    usage: stream.directUsage,
    interrupt,
    error: stream.error,
  });
}
