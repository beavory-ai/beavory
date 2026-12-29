import { BeavoryError } from "@beavory/core";

export const CLI_ERROR_CODE = {
  INVALID_ARGUMENTS: "InvalidArguments",
  INVALID_NAME: "InvalidName",
  TARGET_EXISTS: "TargetExists",
  INVALID_PROJECT: "InvalidProject",
  UNSAFE_PATH: "UnsafePath",
  INVALID_TEMPLATE: "InvalidTemplate",
  INVALID_CONFIGURATION: "InvalidConfiguration",
  SERVER_UNREACHABLE: "ServerUnreachable",
} as const;

export class BeavoryCLIError extends BeavoryError {
  readonly name = "BeavoryCLIError";
}
