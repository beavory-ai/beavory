import { TessarError } from "@tessar/core";

export class TessarSandboxError extends TessarError { }

const INVALID_CONFIGURATION = "InvalidConfiguration";
const SANDBOX_CLOSED = "SandboxClosed";
const SANDBOX_UNAVAILABLE = "SandboxUnavailable";
const SANDBOX_RESTART_REQUIRED = "SandboxRestartRequired";

export function invalidConfiguration(message: string, cause?: unknown): never {
  throw new TessarSandboxError(INVALID_CONFIGURATION, message, { cause });
}

export function sandboxClosed(): TessarSandboxError {
  return new TessarSandboxError(SANDBOX_CLOSED, "The sandbox is closed");
}

export function sandboxUnavailable(message: string, cause?: unknown): TessarSandboxError {
  return new TessarSandboxError(SANDBOX_UNAVAILABLE, message, { cause });
}

export function restartRequired(path: string): TessarSandboxError {
  return new TessarSandboxError(SANDBOX_RESTART_REQUIRED, `${path} appeared after the sandbox started and must stay hidden; restart the sandbox to hide ${path}`);
}
