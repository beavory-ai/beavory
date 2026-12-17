import { TessarError } from "@tessar/core";

export class TessarSandboxError extends TessarError { }

const INVALID_CONFIGURATION = "InvalidConfiguration";
const SANDBOX_CLOSED = "SandboxClosed";
const SANDBOX_UNAVAILABLE = "SandboxUnavailable";
const SANDBOX_RESTART_REQUIRED = "SandboxRestartRequired";
const SANDBOX_ENGINE_FAILED = "SandboxEngineFailed";

export function invalidConfiguration(message: string, cause?: unknown): never {
  throw new TessarSandboxError(INVALID_CONFIGURATION, message, { cause });
}

export function sandboxClosed(): TessarSandboxError {
  return new TessarSandboxError(SANDBOX_CLOSED, "The sandbox is closed");
}

export function sandboxUnavailable(message: string, cause?: unknown): TessarSandboxError {
  return new TessarSandboxError(SANDBOX_UNAVAILABLE, message, { cause });
}

/** A failed call to the engine behind a started sandbox (start() reports these as SandboxUnavailable). */
export function engineFailed(message: string, cause?: unknown, details?: Record<string, unknown>): TessarSandboxError {
  return new TessarSandboxError(SANDBOX_ENGINE_FAILED, message, { cause, ...(details ? { details } : {}) });
}

/** Reports any failure while starting as SandboxUnavailable. */
export function asUnavailable(error: unknown): TessarSandboxError {
  if (error instanceof TessarSandboxError && error.code === SANDBOX_UNAVAILABLE) return error;
  return sandboxUnavailable(error instanceof Error ? error.message : String(error), error);
}

export function restartRequired(path: string): TessarSandboxError {
  return new TessarSandboxError(SANDBOX_RESTART_REQUIRED, `${path} appeared after the sandbox started and must stay hidden; restart the sandbox to hide ${path}`);
}
