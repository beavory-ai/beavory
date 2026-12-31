import { stream, tool, type ErrorInfo, type EventEnvelope, type RuntimeState, type StreamOutcomeStatus } from "@beavory/core";
import { safeError } from "./protocol.js";

const FAILED = "failed" satisfies StreamOutcomeStatus;
type Failing = Pick<RuntimeState, "error" | "tools">;

/** Errors as answers carry them: as they are, or without their text with `server.exposeErrors: false`. */
export class ErrorView {
  constructor(readonly exposed = true) { }
  info(error: ErrorInfo | null): ErrorInfo | null { return this.exposed ? error : safeError(error); }
  record<T extends { error: ErrorInfo | null }>(record: T): T { return { ...record, error: this.info(record.error) }; }
  /** A state or an outcome with its error and its tools' errors. */
  result<T extends Failing>(result: T): T { return { ...result, error: this.info(result.error), tools: result.tools.map(tool => this.record(tool)) }; }
}

/**
 * Run failures are outcomes, not exceptions, so nothing else would print them on the server. Printed as they are: they name
 * the tool or model, and an `Error` made from them would have the stack of this file.
 */
export function logFailure(error: ErrorInfo | null | undefined): void {
  if (error) console.error(error);
}
/** The failures a run tells of while it goes on: of the run itself and of its tools. */
export function logFailureOf(event: EventEnvelope): void {
  if (event.type === stream.error || event.type === tool.end || event.type === stream.end && event.payload.status === FAILED) logFailure(event.payload.error);
}
