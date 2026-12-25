import { BeavoryError } from "@beavory/core";

export class BeavoryWorkspaceError extends BeavoryError { }

const INVALID_PATCH = "InvalidPatch";
const INVALID_PATH = "InvalidPath";
const INVALID_CONFIGURATION = "InvalidConfiguration";

export function invalidConfiguration(message: string, cause?: unknown): never {
  throw new BeavoryWorkspaceError(INVALID_CONFIGURATION, message, { cause });
}

export function invalidPatch(message: string): never {
  throw new BeavoryWorkspaceError(INVALID_PATCH, message, { source: "tool" });
}

export function invalidPath(message: string): never {
  throw new BeavoryWorkspaceError(INVALID_PATH, message, { source: "tool" });
}
