import { BeavoryError } from "@beavory/core";

export class BeavoryRagError extends BeavoryError {
  readonly name = "BeavoryRagError";
}

/** Attribute shared core validation failures without wrapping external errors. */
export function asRagError(error: unknown): unknown {
  if (
    BeavoryError.isInstance(error) &&
    error.constructor === BeavoryError &&
    error.source === "beavory"
  )
    return new BeavoryRagError(error.code, error.message, {
      source: error.source,
      details: error.details,
      cause: error,
    });
  return error;
}
