import type {
  ContinueExperimentOptions, CreateEvalCase, CreateEvalDataset, EvalCaseChanges, CreateFeedback, EvalDatasetChanges, EvalExperiment, EvalResult, EvalResultStatus, EvalRunScore, EvalRunScoresQuery, RunExperimentOptions,
} from "@beavory/evals";
import type { Scope } from "@beavory/core";
import { json, noContent, type EndpointRequest, type EndpointRouter } from "../endpoint.js";
import { bad, body, required, safeError, validateFields, wireModel, HTTP_ERROR_MESSAGE, HTTP_STATUS, PAGE_QUERY_FIELDS, query, ROUTE_PARAM } from "../protocol.js";
import { readQuery, readScope, scoped } from "../access.js";
import type { RuntimeRegistry } from "../../runtime/runtime-registry.js";

export const EVALS_PATH = "/api/evals";
const DATASETS_PATH = EVALS_PATH + "/datasets";
const DATASET_PATH = DATASETS_PATH + "/:datasetId";
const CASES_PATH = DATASET_PATH + "/cases";
const CASE_PATH = EVALS_PATH + "/cases/:caseId";
const EXPERIMENTS_PATH = DATASET_PATH + "/experiments";
const EXPERIMENT_PATH = EVALS_PATH + "/experiments/:experimentId";

const SCORES_PATH = EVALS_PATH + "/scores";

/** What each write takes, as in `@beavory/evals`; the path names the dataset. `parity.types.test.ts` checks the lists are complete. */
export const DATASET_CREATE_FIELDS = ["id", "agentId", "description", "scorers", "scope"] as const satisfies readonly (keyof CreateEvalDataset)[];
export const DATASET_UPDATE_FIELDS = ["description", "scorers"] as const satisfies readonly (keyof EvalDatasetChanges)[];
export const CASE_UPDATE_FIELDS = ["input", "context", "toolResults", "approvals", "expected", "metadata"] as const satisfies readonly (keyof EvalCaseChanges)[];
export const CASE_CREATE_FIELDS = ["id", ...CASE_UPDATE_FIELDS] as const satisfies readonly (keyof CreateEvalCase)[];
/** The request's signal stays out: the experiment goes on after the answer, and `/cancel` stops it. */
export const EXPERIMENT_CONTINUE_FIELDS = ["model", "concurrency", "scope"] as const satisfies readonly (keyof ContinueExperimentOptions)[];
export const EXPERIMENT_START_FIELDS = [...EXPERIMENT_CONTINUE_FIELDS, "modelOptions", "instructions", "repeat"] as const satisfies readonly (keyof RunExperimentOptions)[];
export const FEEDBACK_FIELDS = ["streamId", "score", "comment"] as const satisfies readonly (keyof CreateFeedback)[];
/** The `status` filter of a result list; `parity.types.test.ts` checks it names every status. */
export const RESULT_STATUSES = ["passed", "failed", "error", "waiting"] as const satisfies readonly EvalResultStatus[];

const publicExperiment = (experiment: EvalExperiment): EvalExperiment => ({ ...experiment, error: safeError(experiment.error) });
/** A real tool's error is a server error; a saved one is what the user wrote. */
const publicResult = (result: EvalResult): EvalResult => ({
  ...result, error: safeError(result.error),
  tools: result.tools.map(tool => tool.real && tool.error !== null ? { ...tool, error: HTTP_ERROR_MESSAGE.REQUEST_FAILED } : tool),
});
const publicScore = (score: EvalRunScore): EvalRunScore => ({ ...score, error: safeError(score.error) });
/** Each case or result may have millions of characters; a longer page ends early and has a cursor. */
const LARGE_ITEMS_PAGE_LIMIT = 20;
const shortPage = <T extends { limit?: number }>(options: T): T => ({ ...options, limit: Math.min(options.limit ?? LARGE_ITEMS_PAGE_LIMIT, LARGE_ITEMS_PAGE_LIMIT) });

/** The body's fields, with the ones that every route treats alike checked; Evals checks the others. */
async function fieldsOf(c: EndpointRequest, allowed: readonly string[], needed: readonly string[] = []): Promise<Record<string, any>> {
  const value = await body(c, [...allowed, "scope"], false);
  for (const name of needed) if (typeof value[name] !== "string") bad(name + " is required");
  for (const name of ["id", "scope", "modelOptions"]) if (value[name] !== undefined) validateFields({ [name]: value[name] });
  wireModel(value.model, true);
  return { ...value, scope: scoped(c.scope, value.scope) };
}

export function registerEvals(app: EndpointRouter, runtimes: () => RuntimeRegistry) {
  const evals = () => required(runtimes().evals);
  const datasetId = (c: EndpointRequest) => c.param(ROUTE_PARAM.DATASET_ID)!;
  const caseId = (c: EndpointRequest) => c.param(ROUTE_PARAM.CASE_ID)!;
  const experimentId = (c: EndpointRequest) => c.param(ROUTE_PARAM.EXPERIMENT_ID)!;
  const page = (c: EndpointRequest, fields: readonly string[] = []) => {
    const { scope, query } = readQuery(c, [...PAGE_QUERY_FIELDS, ...fields]);
    return { ...query, scope } as { scope: Scope | undefined; limit?: number; status?: string };
  };
  const remove = async (removed: Promise<boolean>) => {
    if (!await removed) required(null);
    return noContent();
  };

  app.get(DATASETS_PATH, async c => json(await evals().datasets.list(page(c, ["agentId"]))));
  app.post(DATASETS_PATH, async c => json(await evals().datasets.create(await fieldsOf(c, DATASET_CREATE_FIELDS) as CreateEvalDataset), HTTP_STATUS.CREATED));
  app.get(DATASET_PATH, async c => json(required(await evals().datasets.get(datasetId(c), { scope: readScope(c) }))));
  app.patch(DATASET_PATH, async c => {
    const { scope, ...changes } = await fieldsOf(c, DATASET_UPDATE_FIELDS);
    return json(await evals().datasets.update(datasetId(c), changes, { scope }));
  });
  app.delete(DATASET_PATH, async c => remove(evals().datasets.delete(datasetId(c), { scope: readScope(c) })));

  app.get(CASES_PATH, async c => json(await evals().cases.list({ ...shortPage(page(c)), datasetId: datasetId(c) })));
  app.post(CASES_PATH, async c => {
    const { scope, ...evalCase } = await fieldsOf(c, CASE_CREATE_FIELDS);
    return json(await evals().cases.create({ ...evalCase, datasetId: datasetId(c) } as CreateEvalCase, { scope }), HTTP_STATUS.CREATED);
  });
  app.post(CASES_PATH + "/from-run", async c => {
    const { scope, streamId } = await fieldsOf(c, ["streamId"], ["streamId"]);
    return json(await evals().cases.createFromRun({ datasetId: datasetId(c), streamId }, { scope }), HTTP_STATUS.CREATED);
  });
  app.get(CASE_PATH, async c => json(required(await evals().cases.get(caseId(c), { scope: readScope(c) }))));
  app.patch(CASE_PATH, async c => {
    const { scope, ...changes } = await fieldsOf(c, CASE_UPDATE_FIELDS);
    return json(await evals().cases.update(caseId(c), changes, { scope }));
  });
  app.delete(CASE_PATH, async c => remove(evals().cases.delete(caseId(c), { scope: readScope(c) })));

  app.get(EVALS_PATH + "/scorers", async c => {
    query(c, []);
    return json(await evals().scorers.list());
  });

  app.get(EXPERIMENTS_PATH, async c => {
    const { items, nextCursor } = await evals().experiments.list({ ...page(c), datasetId: datasetId(c) });
    return json({ items: items.map(publicExperiment), nextCursor });
  });
  app.post(EXPERIMENTS_PATH, async c => {
    const options = await fieldsOf(c, EXPERIMENT_START_FIELDS);
    return json(publicExperiment(await evals().experiments.start({ ...options, datasetId: datasetId(c) })), HTTP_STATUS.CREATED);
  });
  const experiment = async (c: EndpointRequest, scope: Scope | undefined) => required(await evals().experiments.get(experimentId(c), { scope }));
  app.get(EXPERIMENT_PATH, async c => json(publicExperiment(await experiment(c, readScope(c)))));
  app.delete(EXPERIMENT_PATH, async c => remove(evals().experiments.delete(experimentId(c), { scope: readScope(c) })));
  app.get(EXPERIMENT_PATH + "/results", async c => {
    const options = shortPage(page(c, ["status"]));
    if (options.status !== undefined && !(RESULT_STATUSES as readonly string[]).includes(options.status)) bad("Invalid status");
    await experiment(c, options.scope);
    const { items, nextCursor } = await evals().experiments.results(experimentId(c), options as { status?: EvalResultStatus });
    return json({ items: items.map(publicResult), nextCursor });
  });
  app.get(EXPERIMENT_PATH + "/compare", async c => {
    const { scope, query: { baselineId } } = readQuery(c, ["baselineId"]);
    if (!baselineId) bad("baselineId is required");
    return json(await evals().experiments.compare(baselineId, experimentId(c), { scope }));
  });
  app.post(EXPERIMENT_PATH + "/answer", async c => {
    const { resultId, answers, ...options } = await fieldsOf(c, ["resultId", "answers", ...EXPERIMENT_CONTINUE_FIELDS], ["resultId"]);
    return json(publicExperiment(await evals().experiments.answer(experimentId(c), { resultId, answers }, options)));
  });
  app.post(EXPERIMENT_PATH + "/continue", async c => json(publicExperiment(await evals().experiments.continue(experimentId(c), await fieldsOf(c, EXPERIMENT_CONTINUE_FIELDS)))));
  app.post(EXPERIMENT_PATH + "/cancel", async c => {
    const { scope } = await fieldsOf(c, []);
    return json(publicExperiment(await evals().experiments.cancel(experimentId(c), { scope })));
  });

  app.get(SCORES_PATH, async c => {
    const { agentId, streamId, scorer, passed, ...options } = page(c, ["agentId", "scorer", "passed", "streamId"]) as Record<string, any>;
    if (!agentId) bad("agentId is required");
    if (passed !== undefined && passed !== "true" && passed !== "false") bad("Invalid passed");
    // An empty scorer, which no scorer can have, is users' feedback.
    const query: EvalRunScoresQuery = { ...options, agentId, streamId, scorer: scorer === "" ? null : scorer, passed: passed === undefined ? undefined : passed === "true" };
    const { items, nextCursor } = await evals().monitor.scores(query);
    return json({ items: items.map(publicScore), nextCursor });
  });
  app.get(SCORES_PATH + "/summary", async c => {
    const { scope, query: { agentId, since } } = readQuery(c, ["agentId", "since"]);
    if (!agentId) bad("agentId is required");
    return json(await evals().monitor.summary({ agentId, since, scope }));
  });
  app.delete(SCORES_PATH + "/:streamId", async c => remove(evals().monitor.delete({ streamId: c.param(ROUTE_PARAM.STREAM_ID)! }, { scope: readScope(c) })));
  app.post(EVALS_PATH + "/feedback", async c => {
    const { scope, ...feedback } = await fieldsOf(c, FEEDBACK_FIELDS);
    return json(await evals().feedback.create(feedback as CreateFeedback, { scope }), HTTP_STATUS.CREATED);
  });
}
