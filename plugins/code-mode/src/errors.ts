import { TessarError } from "@tessar/core";

export class TessarCodeModeError extends TessarError { }

export const INVALID_CONFIGURATION = "InvalidConfiguration";

export function invalidConfiguration(message: string): never {
  throw new TessarCodeModeError(INVALID_CONFIGURATION, message);
}
