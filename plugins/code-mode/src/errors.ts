import { BeavoryError } from "@beavory/core";

export class BeavoryCodeModeError extends BeavoryError { }

export const INVALID_CONFIGURATION = "InvalidConfiguration";

export function invalidConfiguration(message: string): never {
  throw new BeavoryCodeModeError(INVALID_CONFIGURATION, message);
}
