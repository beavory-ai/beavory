import { BeavoryError } from "@beavory/core";
import { BeavoryWorkspaceError } from "../errors.js";

export const FILE_ERROR = {
  INVALID_PATCH: "InvalidPatch",
  INVALID_PATH: "InvalidPath",
  INVALID_EDIT: "InvalidEdit",
  INVALID_READ: "InvalidRead",
  PATCH_WRITE_FAILED: "PatchWriteFailed",
  CANCELLED: "Cancelled",
} as const;

const TOOL_ERRORS = new Set<string>([
  FILE_ERROR.INVALID_PATH, FILE_ERROR.INVALID_PATCH, FILE_ERROR.INVALID_EDIT, FILE_ERROR.INVALID_READ,
  FILE_ERROR.PATCH_WRITE_FAILED,
]);
/** The filesystem codes a failure keeps, beside those of a sandbox; others become EIO. */
const IO_CODES = new Set([
  "ENOENT", "EACCES", "EEXIST", "ENOTDIR", "EISDIR", "ENOTEMPTY", "EROFS", "ENOSPC", "EXDEV", "EFBIG", "EINTR",
]);
const IO_ERROR = "EIO";
const PERMISSION_DENIED = "EACCES";
const NOT_PERMITTED = "EPERM";

/** Thrown inside a file operation and turned into the error the model sees at its boundary. */
export class FileFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly paths?: string[],
    readonly failure?: FileFailure,
  ) {
    super(message);
  }

  /** The failure of a patch that already published some files. */
  partial(paths: string[]): FileFailure {
    return new FileFailure(FILE_ERROR.PATCH_WRITE_FAILED, `Patch stopped after writing: ${paths.join(", ")}`, paths, this);
  }
}

export function fail(code: string, message: string): never {
  throw new FileFailure(code, message);
}

export function invalidPath(message: string): never {
  fail(FILE_ERROR.INVALID_PATH, message);
}

/** Throws when the operation's signal was aborted. */
export type Check = () => void;

/** A filesystem error, with its code and without the host path Node appends to the message. */
export function toFailure(error: unknown): FileFailure {
  if (error instanceof FileFailure) return error;
  if (!(error instanceof Error) || typeof (error as NodeJS.ErrnoException).code !== "string") throw error;
  const { code, syscall } = error as NodeJS.ErrnoException;
  const end = syscall === undefined ? -1 : error.message.indexOf(`, ${syscall}`);
  const mapped = code === NOT_PERMITTED ? PERMISSION_DENIED : IO_CODES.has(code!) || BeavoryError.isInstance(error) ? code! : IO_ERROR;
  return new FileFailure(mapped, end === -1 ? error.message : error.message.slice(0, end));
}

function fileError(failure: FileFailure, signal: AbortSignal | undefined, display: (text: string) => string): unknown {
  if (failure.code === FILE_ERROR.CANCELLED && signal?.aborted) return signal.reason;
  const message = display(failure.message);
  if (!TOOL_ERRORS.has(failure.code)) return Object.assign(new Error(message), { code: failure.code });
  return new BeavoryWorkspaceError(failure.code, message, {
    source: "tool",
    ...(failure.paths && { details: { paths: failure.paths.map(display) } }),
    ...(failure.failure && { cause: fileError(failure.failure, signal, display) }),
  });
}

export async function runFileOperation<Result>(
  signal: AbortSignal | undefined,
  operation: (check: Check) => Promise<Result>,
  /** Rewrites host paths in failures to the paths the model uses. */
  display?: { toModel(text: string): string },
): Promise<Result> {
  signal?.throwIfAborted();
  const check = () => {
    if (signal?.aborted) throw new FileFailure(FILE_ERROR.CANCELLED, "Filesystem operation cancelled");
  };
  try {
    return await operation(check);
  } catch (error) {
    throw fileError(toFailure(error), signal, (text) => display ? display.toModel(text) : text);
  }
}
