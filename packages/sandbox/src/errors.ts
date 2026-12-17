import { TessarError } from "@tessar/core";

export class TessarSandboxError extends TessarError { }

const INVALID_CONFIGURATION = "InvalidConfiguration";
const SANDBOX_CLOSED = "SandboxClosed";

export function invalidConfiguration(message: string, cause?: unknown): never {
  throw new TessarSandboxError(INVALID_CONFIGURATION, message, { cause });
}

export function sandboxClosed(): TessarSandboxError {
  return new TessarSandboxError(SANDBOX_CLOSED, "The sandbox is closed");
}
