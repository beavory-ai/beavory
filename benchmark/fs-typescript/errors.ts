import { BeavoryError } from "@beavory/core";

export class BeavoryFsError extends BeavoryError { }

const INVALID_PATCH = "InvalidPatch";
const INVALID_PATH = "InvalidPath";
const INVALID_CONFIGURATION = "InvalidConfiguration";

export function invalidConfiguration(message: string): never {
  throw new BeavoryFsError(INVALID_CONFIGURATION, message);
}

export function invalidPatch(message: string): never {
  throw new BeavoryFsError(INVALID_PATCH, message, { source: "tool" });
}

export function invalidPath(message: string): never {
  throw new BeavoryFsError(INVALID_PATH, message, { source: "tool" });
}
