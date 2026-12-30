import { expectTypeOf, test } from "vitest";
import type { AgentCallOptions, SendSignalOptions, Session, SessionCallOptions, SessionOptions } from "@beavory/core";
import type { GraphCallOptions, GraphRunStatus } from "@beavory/graph";
import type {
  ContinueExperimentOptions, CreateEvalCase, CreateEvalDataset, CreateFeedback, EvalCaseChanges, EvalDatasetChanges, EvalErrorCode, EvalResultStatus, Evals, RunExperimentOptions,
} from "@beavory/evals";
import type { ServerEvals } from "../src/index.js";
import {
  CASE_CREATE_FIELDS, CASE_UPDATE_FIELDS, DATASET_CREATE_FIELDS, DATASET_UPDATE_FIELDS, EXPERIMENT_CONTINUE_FIELDS, EXPERIMENT_START_FIELDS, FEEDBACK_FIELDS, RESULT_STATUSES,
} from "../src/http/routes/evals.js";
import { AGENT_CALL_OPTION_FIELDS, EVAL_ERROR_CODE, SESSION_CALL_OPTION_FIELDS } from "../src/http/protocol.js";
import { AGENT_SIGNAL_FIELDS } from "../src/http/routes/agents.js";
import { GRAPH_CALL_OPTION_FIELDS, GRAPH_RESUME_OPTION_FIELDS, RUN_STATUSES } from "../src/http/routes/graphs.js";
import { SESSION_CREATE_FIELDS, SESSION_SIGNAL_FIELDS } from "../src/http/routes/sessions.js";

/** Every key of every member of a union. */
type KeysOf<T> = T extends unknown ? keyof T : never;
/** A core call's options as JSON: the request's signal is the server's, and `outputSchema` travels as `outputJsonSchema`. */
type WireCallKeys<T> = Exclude<KeysOf<T>, "signal" | "outputSchema"> | "outputJsonSchema";

// Each server key list names exactly the keys of its core type, so a key added to core fails here until the server accepts it.
test("the server's accepted body keys are core's", () => {
  expectTypeOf<(typeof AGENT_CALL_OPTION_FIELDS)[number]>().toEqualTypeOf<WireCallKeys<AgentCallOptions>>();
  expectTypeOf<(typeof SESSION_CALL_OPTION_FIELDS)[number]>().toEqualTypeOf<WireCallKeys<SessionCallOptions>>();
  expectTypeOf<(typeof AGENT_SIGNAL_FIELDS)[number]>().toEqualTypeOf<KeysOf<SendSignalOptions>>();
  expectTypeOf<(typeof SESSION_SIGNAL_FIELDS)[number]>().toEqualTypeOf<KeysOf<Parameters<Session["sendSignal"]>[0]>>();
  expectTypeOf<(typeof SESSION_CREATE_FIELDS)[number]>().toEqualTypeOf<keyof SessionOptions>();
  // The server passes the store and the request's signal; a resume or recover names its run in the body, not in runId.
  expectTypeOf<(typeof GRAPH_CALL_OPTION_FIELDS)[number]>().toEqualTypeOf<Exclude<keyof GraphCallOptions, "store" | "signal">>();
  expectTypeOf<(typeof GRAPH_RESUME_OPTION_FIELDS)[number]>().toEqualTypeOf<Exclude<keyof GraphCallOptions, "store" | "signal" | "runId">>();
});

test("the server's graph run status filter accepts exactly the graph's run statuses", () => {
  expectTypeOf<(typeof RUN_STATUSES)[number]>().toEqualTypeOf<GraphRunStatus>();
});

test("the server's evals body keys and result statuses are those of @beavory/evals", () => {
  expectTypeOf<(typeof DATASET_CREATE_FIELDS)[number]>().toEqualTypeOf<keyof CreateEvalDataset>();
  expectTypeOf<(typeof DATASET_UPDATE_FIELDS)[number]>().toEqualTypeOf<keyof EvalDatasetChanges>();
  // The path names the dataset; the request's signal does not reach the experiment, which goes on after the answer.
  expectTypeOf<(typeof CASE_CREATE_FIELDS)[number]>().toEqualTypeOf<Exclude<keyof CreateEvalCase, "datasetId">>();
  expectTypeOf<(typeof CASE_UPDATE_FIELDS)[number]>().toEqualTypeOf<keyof EvalCaseChanges>();
  expectTypeOf<(typeof EXPERIMENT_START_FIELDS)[number]>().toEqualTypeOf<Exclude<keyof RunExperimentOptions, "datasetId" | "signal">>();
  expectTypeOf<(typeof EXPERIMENT_CONTINUE_FIELDS)[number]>().toEqualTypeOf<Exclude<keyof ContinueExperimentOptions, "signal">>();
  expectTypeOf<(typeof FEEDBACK_FIELDS)[number]>().toEqualTypeOf<keyof CreateFeedback>();
  expectTypeOf<(typeof RESULT_STATUSES)[number]>().toEqualTypeOf<EvalResultStatus>();
  expectTypeOf<(typeof EVAL_ERROR_CODE)[keyof typeof EVAL_ERROR_CODE]>().toEqualTypeOf<EvalErrorCode>();
});

test("the server serves every operation of Evals but both runs", () => {
  expectTypeOf<Evals>().toExtend<ServerEvals>();
  expectTypeOf<keyof ServerEvals>().toEqualTypeOf<Extract<keyof Evals, string>>();
  expectTypeOf<keyof ServerEvals["datasets"]>().toEqualTypeOf<keyof Evals["datasets"]>();
  expectTypeOf<keyof ServerEvals["cases"]>().toEqualTypeOf<keyof Evals["cases"]>();
  expectTypeOf<keyof ServerEvals["experiments"]>().toEqualTypeOf<Exclude<keyof Evals["experiments"], "run">>();
  // A pass of a monitor spends money on the developer's schedule, not on a request.
  expectTypeOf<keyof ServerEvals["monitor"]>().toEqualTypeOf<Exclude<keyof Evals["monitor"], "run">>();
  expectTypeOf<keyof ServerEvals["scorers"]>().toEqualTypeOf<keyof Evals["scorers"]>();
  expectTypeOf<keyof ServerEvals["feedback"]>().toEqualTypeOf<keyof Evals["feedback"]>();
});
