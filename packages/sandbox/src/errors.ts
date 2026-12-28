import { BeavoryError } from "@beavory/core";

export class BeavorySandboxError extends BeavoryError { }

const INVALID_CONFIGURATION = "InvalidConfiguration";
const SANDBOX_CLOSED = "SandboxClosed";
const SANDBOX_UNAVAILABLE = "SandboxUnavailable";
const SANDBOX_RESTART_REQUIRED = "SandboxRestartRequired";
export const SANDBOX_ENGINE_FAILED = "SandboxEngineFailed";

export function invalidConfiguration(message: string, cause?: unknown): never {
  throw new BeavorySandboxError(INVALID_CONFIGURATION, message, { cause });
}

export function sandboxClosed(): BeavorySandboxError {
  return new BeavorySandboxError(SANDBOX_CLOSED, "The sandbox is closed");
}

export function sandboxUnavailable(message: string, cause?: unknown): BeavorySandboxError {
  return new BeavorySandboxError(SANDBOX_UNAVAILABLE, message, { cause });
}

/** A failed call to the engine behind a started sandbox (start() reports these as SandboxUnavailable). */
export function engineFailed(message: string, cause?: unknown, details?: Record<string, unknown>): BeavorySandboxError {
  return new BeavorySandboxError(SANDBOX_ENGINE_FAILED, message, { cause, ...(details ? { details } : {}) });
}

/** Reports any failure while starting as SandboxUnavailable. */
export function asUnavailable(error: unknown): BeavorySandboxError {
  if (error instanceof BeavorySandboxError && error.code === SANDBOX_UNAVAILABLE) return error;
  return sandboxUnavailable(error instanceof Error ? error.message : String(error), error);
}

export function restartRequired(path: string): BeavorySandboxError {
  return new BeavorySandboxError(SANDBOX_RESTART_REQUIRED, `${path} appeared after the sandbox started and must stay hidden; restart the sandbox to hide ${path}`);
}
