import { BeavoryError } from "@beavory/core";

export const EVAL_ERROR_CODE = {
  DATASET_NOT_FOUND: "EvalDatasetNotFound",
  CASE_NOT_FOUND: "EvalCaseNotFound",
  EXPERIMENT_NOT_FOUND: "EvalExperimentNotFound",
  RESULT_NOT_FOUND: "EvalResultNotFound",
  CONFLICT: "EvalConflict",
  CHANGED: "EvalChanged",
} as const;
export type EvalErrorCode = (typeof EVAL_ERROR_CODE)[keyof typeof EVAL_ERROR_CODE];
/** Core's code for a bad definition or option. */
export const INVALID_CONFIGURATION = "InvalidConfiguration";

export class BeavoryEvalError extends BeavoryError {
  readonly name = "BeavoryEvalError";
}

export function evalError(code: EvalErrorCode, message: string, details?: Record<string, unknown>): never {
  throw new BeavoryEvalError(code, message, { details });
}
