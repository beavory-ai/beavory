import type { ClientSession, Collection, Filter } from "mongodb";
import { canonicalJson, immutable, limitOf, type Page, type PageOptions, type StateQuery } from "@beavory/core";
import {
  answerEvalCase, changeEvalCase, changeEvalDataset, claimEvalExperiment, evalAfter, evalAlreadyExists, evalBinding, evalCaseNotFound, evalDatasetInUse, evalDatasetNotFound,
  claimEvalMonitor, evalExperimentNotFound, evalMonitorId, evalPage, evalResultId, evalScoreDays, finishEvalMonitor, prepareEvalRunScore, renewEvalMonitor, finishEvalExperiment, prepareEvalCase, prepareEvalDataset, prepareEvalExperiment, renewEvalExperiment, saveEvalResult,
  type EvalCase, type EvalDataset, type EvalExperiment, type EvalMonitor, type EvalProgress, type EvalReplay, type EvalResult, type EvalRunScore, type EvalStore,
} from "@beavory/evals";
import { openDatabase, type MongoDBStorageOptions } from "./database.js";
import { scopeFilter, scopeTokens, type Row } from "./queries.js";
import { initializeEvalSchema } from "./schema.js";
import { isDuplicateKey, refuseTooLarge, transaction } from "./transaction.js";
import { guardClosed } from "./closed.js";

const EVAL_STORE_CLOSED = "Eval store closed";

/** An experiment is stored in two parts: `body` is written once, and a result reads and writes only `state`. */
const bodyOf = ({ status, version, leaseExpiresAt, summary, error, updatedAt, endedAt, ...body }: EvalExperiment): string => canonicalJson(body);
const stateOf = ({ id, scope, status, version, leaseExpiresAt, summary, error, updatedAt, endedAt }: EvalProgress): string =>
  canonicalJson({ id, scope, status, version, leaseExpiresAt, summary, error, updatedAt, endedAt });
type Lists = Parameters<typeof evalBinding>[0];
/** A replay can be large and only `getReplay` needs it. */
const WITHOUT_REPLAY = { replay: 0 } as const;

/** An EvalStore in the developer's MongoDB database; `close()` leaves the client open; later calls reject `Disposed`. */
export async function createMongoDBEvalStore(options: MongoDBStorageOptions): Promise<EvalStore> {
  const db = openDatabase(options);
  const { datasets, cases, experiments, results, monitors, runScores } = await initializeEvalSchema(db);
  const write = <T>(action: (session: ClientSession) => Promise<T>) => transaction(db, action).catch(refuseTooLarge);
  const parse = <T>({ body, state }: Row): T => immutable({ ...JSON.parse(body), ...(state ? JSON.parse(state) : {}) }) as T;
  const find = async <T>(rows: Collection<Row>, id: string, query?: StateQuery, session?: ClientSession): Promise<T | null> => {
    const row = await rows.findOne({ _id: id, ...scopeFilter(query?.scope) }, { session, projection: WITHOUT_REPLAY });
    return row ? parse<T>(row) : null;
  };
  const list = async <T extends { id: string; createdAt: string; ranAt?: string }>(
    rows: Collection<Row>, name: Lists, query: StateQuery & PageOptions, equal: Record<string, string | undefined>, direction: 1 | -1,
  ): Promise<Page<T>> => {
    const limit = limitOf(query.limit), binding = evalBinding(name, query), after = evalAfter(query, binding), next = direction === 1 ? "$gt" : "$lt";
    const filter: Filter<Row> = { ...scopeFilter(query.scope), ...Object.fromEntries(Object.entries(equal).filter(([, value]) => value !== undefined)) };
    if (after) filter.$or = [{ sortDate: { [next]: after[0] } }, { sortDate: after[0], _id: { [next]: after[1] } }];
    const found = await rows.find(filter, { projection: WITHOUT_REPLAY }).sort({ sortDate: direction, _id: direction }).limit(limit + 1).toArray();
    return evalPage(found.map((row) => parse<T>(row)), limit, binding);
  };
  const insert = async (rows: Collection<Row>, { id, createdAt, scope }: EvalDataset | EvalCase | EvalExperiment, fields: { body: string;[key: string]: unknown }, session?: ClientSession) => {
    try {
      await rows.insertOne({ _id: id, sortDate: createdAt, scopeTokens: scopeTokens(scope), ...fields }, { session });
    } catch (error) {
      if (isDuplicateKey(error)) evalAlreadyExists(id);
      throw error;
    }
  };
  const update = async <T extends { id: string }>(rows: Collection<Row>, row: T, session: ClientSession): Promise<T> => {
    await rows.updateOne({ _id: row.id }, { $set: { body: canonicalJson(row) } }, { session });
    return row;
  };
  const queues = new Map<string, Promise<unknown>>();
  /** Additions to one dataset one after another: each writes the dataset, so at the same time all but one would start again. */
  const add = <T>(datasetId: string, action: (session: ClientSession) => Promise<T>): Promise<T> => {
    const turn = () => write(action), added = (queues.get(datasetId) ?? Promise.resolve()).then(turn, turn);
    const leave = () => { if (queues.get(datasetId) === added) queues.delete(datasetId); };
    queues.set(datasetId, added);
    added.then(leave, leave);
    return added;
  };
  /** Reads a dataset to add to it. The write makes a delete at the same time conflict, which a snapshot read does not. */
  const extend = async (id: string, query: StateQuery | undefined, session: ClientSession): Promise<EvalDataset> => {
    const row = await datasets.findOneAndUpdate({ _id: id, ...scopeFilter(query?.scope) }, { $inc: { additions: 1 } }, { session });
    return row ? parse<EvalDataset>(row) : evalDatasetNotFound(id);
  };
  const progress = async (id: string, session: ClientSession): Promise<EvalProgress> => {
    const row = await experiments.findOne({ _id: id }, { session, projection: { state: 1 } });
    return row ? immutable(JSON.parse(row.state)) as EvalProgress : evalExperimentNotFound(id);
  };
  const advance = async <T extends EvalProgress>(next: T, session: ClientSession): Promise<T> => {
    await experiments.updateOne({ _id: next.id }, { $set: { state: stateOf(next) } }, { session });
    return next;
  };
  // A snapshot transaction makes each read-check-write atomic: a concurrent write to the record aborts and retries it.
  const monitorOf = async (id: string, session: ClientSession) => {
    const row = await monitors.findOne({ _id: id }, { session });
    return row ? parse<EvalMonitor>(row) : null;
  };
  let closed = false;
  return guardClosed<EvalStore>({
    createDataset: async (input) => {
      const row = prepareEvalDataset(input);
      await insert(datasets, row, { agentId: row.agentId, body: canonicalJson(row) }).catch(refuseTooLarge);
      return row;
    },
    getDataset: async (id, query) => find<EvalDataset>(datasets, id, query),
    listDatasets: async (query = {}) => list<EvalDataset>(datasets, "datasets", query, { agentId: query.agentId }, -1),
    updateDataset: async (id, changes, query) => write(async (session) =>
      update(datasets, changeEvalDataset(await find<EvalDataset>(datasets, id, query, session) ?? evalDatasetNotFound(id), changes), session)),
    deleteDataset: async (id, query) => write(async (session) => {
      if (!await find(datasets, id, query, session)) return false;
      if (await experiments.findOne({ datasetId: id }, { session, projection: { _id: 1 } })) evalDatasetInUse(id);
      await cases.deleteMany({ datasetId: id }, { session });
      await datasets.deleteOne({ _id: id }, { session });
      return true;
    }),
    createCase: async (input, query) => add(input.datasetId, async (session) => {
      const row = prepareEvalCase(await extend(input.datasetId, query, session), input);
      await insert(cases, row, { datasetId: row.datasetId, body: canonicalJson(row) }, session);
      return row;
    }),
    getCase: async (id, query) => find<EvalCase>(cases, id, query),
    listCases: async (query) => list<EvalCase>(cases, "cases", query, { datasetId: query.datasetId }, 1),
    updateCase: async (id, changes, query) => write(async (session) =>
      update(cases, changeEvalCase(await find<EvalCase>(cases, id, query, session) ?? evalCaseNotFound(id), changes), session)),
    answerCase: async (id, answers, query) => write(async (session) =>
      update(cases, answerEvalCase(await find<EvalCase>(cases, id, query, session) ?? evalCaseNotFound(id), answers), session)),
    deleteCase: async (id, query) => (await cases.deleteOne({ _id: id, ...scopeFilter(query?.scope) })).deletedCount > 0,
    createExperiment: async (input) => add(input.datasetId, async (session) => {
      await extend(input.datasetId, { scope: input.scope }, session);
      const row = prepareEvalExperiment(input);
      await insert(experiments, row, { datasetId: row.datasetId, body: bodyOf(row), state: stateOf(row) }, session);
      return row;
    }),
    getExperiment: async (id, query) => find<EvalExperiment>(experiments, id, query),
    listExperiments: async (query) => list<EvalExperiment>(experiments, "experiments", query, { datasetId: query.datasetId }, -1),
    claimExperiment: async (id, version, query) => write(async (session) => advance(claimEvalExperiment(await find<EvalExperiment>(experiments, id, query, session) ?? evalExperimentNotFound(id), version), session)),
    renewExperiment: async (id, version) => write(async (session) => advance(renewEvalExperiment(await progress(id, session), version), session)),
    saveResult: async (id, version, value, replay) => write(async (session) => {
      const previous = await find<EvalResult>(results, evalResultId(id, value.caseId, value.repetition), undefined, session);
      const saved = saveEvalResult(await progress(id, session), version, value, replay, previous), { result } = saved;
      await results.replaceOne({ _id: result.id }, {
        experimentId: id, status: result.status, sortDate: result.createdAt, scopeTokens: scopeTokens(result.scope), body: canonicalJson(result),
        replay: saved.replay && canonicalJson(saved.replay),
      }, { session, upsert: true });
      return { experiment: await advance(saved.experiment, session), result };
    }),
    finishExperiment: async (id, version, outcome) => write(async (session) => advance(finishEvalExperiment(await progress(id, session), version, outcome), session)),
    deleteExperiment: async (id, query) => write(async (session) => {
      if (!await find(experiments, id, query, session)) return false;
      await results.deleteMany({ experimentId: id }, { session });
      await experiments.deleteOne({ _id: id }, { session });
      return true;
    }),
    getResult: async (id, query) => find<EvalResult>(results, id, query),
    listResults: async (query) => list<EvalResult>(results, "results", query, { experimentId: query.experimentId, status: query.status }, 1),
    getReplay: async (id) => {
      const row = await results.findOne({ _id: id }, { projection: { replay: 1 } });
      return row?.replay ? immutable(JSON.parse(row.replay)) as EvalReplay : null;
    },
    claimMonitor: async (claim) => write(async (session) => {
      const next = claimEvalMonitor(await monitorOf(evalMonitorId(claim.agentId, claim.scope), session), claim);
      if (next) await monitors.replaceOne({ _id: next.id }, { body: canonicalJson(next) }, { session, upsert: true });
      return next;
    }),
    renewMonitor: async (id, version) => write(async (session) => update(monitors, renewEvalMonitor(await monitorOf(id, session), id, version), session)),
    finishMonitor: async (id, version, position) => write(async (session) => update(monitors, finishEvalMonitor(await monitorOf(id, session), id, version, position), session)),
    saveRunScores: async (scores) => {
      const rows = scores.map(prepareEvalRunScore);
      await write(async (session) => {
        for (const row of rows)
          await runScores.replaceOne({ _id: row.id }, {
            agentId: row.agentId, streamId: row.streamId, scorer: row.scorer ?? "", passed: String(row.passed ?? ""), score: row.score, broken: row.error !== null,
            sortDate: row.ranAt, scopeTokens: scopeTokens(row.scope), body: canonicalJson(row),
          }, { session, upsert: true });
      });
    },
    listRunScores: async (query) => list<EvalRunScore>(runScores, "runScores", query,
      { agentId: query.agentId, streamId: query.streamId, scorer: query.scorer === null ? "" : query.scorer, passed: query.passed?.toString() }, -1),
    summarizeRunScores: async ({ agentId, since, scope }) => evalScoreDays(await runScores.aggregate<Parameters<typeof evalScoreDays>[0][number]>([
      { $match: { agentId, sortDate: { $gte: since }, ...scopeFilter(scope) } },
      {
        $group: {
          _id: { day: { $substrBytes: ["$sortDate", 0, 10] }, scorer: "$scorer" }, count: { $sum: { $cond: [{ $eq: ["$score", null] }, 0, 1] } }, average: { $avg: "$score" },
          failed: { $sum: { $cond: [{ $eq: ["$passed", "false"] }, 1, 0] } }, errors: { $sum: { $cond: ["$broken", 1, 0] } },
        },
      },
      { $project: { _id: 0, day: "$_id.day", scorer: "$_id.scorer", count: 1, average: 1, failed: 1, errors: 1 } },
    ]).toArray()),
    deleteRunScores: async (streamId, query) => (await runScores.deleteMany({ streamId, ...scopeFilter(query?.scope) })).deletedCount > 0,
    close: async () => {
      closed = true;
    },
  }, () => closed, EVAL_STORE_CLOSED);
}
