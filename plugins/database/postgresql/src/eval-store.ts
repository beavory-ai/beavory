import type { PoolClient } from "pg";
import { canonicalJson, immutable, limitOf, type Page, type PageOptions, type StateQuery } from "@beavory/core";
import {
  answerEvalCase, changeEvalCase, changeEvalDataset, claimEvalExperiment, evalAfter, evalAlreadyExists, evalBinding, evalCaseNotFound, evalDatasetInUse, evalDatasetNotFound,
  evalExperimentNotFound, evalPage, evalResultId, finishEvalExperiment, prepareEvalCase, prepareEvalDataset, prepareEvalExperiment, renewEvalExperiment, saveEvalResult,
  type EvalCase, type EvalDataset, type EvalExperiment, type EvalProgress, type EvalReplay, type EvalResult, type EvalStore,
} from "@beavory/evals";
import { openDatabase, type PostgresqlStorageOptions } from "./database.js";
import { scopeFilter, select } from "./queries.js";
import { EVAL_TABLE, initializeEvalSchema } from "./schema.js";
import { refuseLongId, transaction } from "./transaction.js";
import { guardClosed } from "./closed.js";

const EVAL_STORE_CLOSED = "Eval store closed";

/** An experiment is stored in two parts: `body` is written once, and a result reads and writes only `state`. */
const bodyOf = ({ status, version, leaseExpiresAt, summary, error, updatedAt, endedAt, ...body }: EvalExperiment): string => canonicalJson(body);
const stateOf = ({ id, scope, status, version, leaseExpiresAt, summary, error, updatedAt, endedAt }: EvalProgress): string =>
  canonicalJson({ id, scope, status, version, leaseExpiresAt, summary, error, updatedAt, endedAt });
type Lists = Parameters<typeof evalBinding>[0];

/** An EvalStore in the developer's PostgreSQL pool; `close()` leaves the pool open; later calls reject `Disposed`. */
export async function createPostgresqlEvalStore(options: PostgresqlStorageOptions): Promise<EvalStore> {
  const db = openDatabase(options);
  await initializeEvalSchema(db);
  const datasets = db.table(EVAL_TABLE.DATASETS), cases = db.table(EVAL_TABLE.CASES), experiments = db.table(EVAL_TABLE.EXPERIMENTS), results = db.table(EVAL_TABLE.RESULTS);
  const columns = (table: string) => table === experiments ? "body,state" : "body";
  const parse = <T>({ body, state }: { body: object; state?: object }): T => immutable({ ...body, ...state }) as T;
  const find = async <T>(client: Pick<PoolClient, "query">, table: string, id: string, query?: StateQuery): Promise<T | null> => {
    const values: unknown[] = [id], rows = await select(client, `SELECT ${columns(table)} FROM ${table} WHERE id=$1 AND ${scopeFilter(query?.scope, values, "scope")}`, values);
    return rows[0] ? parse<T>(rows[0]) : null;
  };
  /** `direction`: `>` lists oldest first, `<` newest first. */
  const list = async <T extends { id: string; createdAt: string }>(
    table: string, name: Lists, query: StateQuery & PageOptions, equal: Record<string, string | undefined>, direction: ">" | "<",
  ): Promise<Page<T>> => {
    const limit = limitOf(query.limit), binding = evalBinding(name, query), after = evalAfter(query, binding);
    const values: unknown[] = [], where = [scopeFilter(query.scope, values, "scope")], order = direction === ">" ? "" : " DESC";
    for (const [column, value] of Object.entries(equal)) if (value !== undefined) where.push(`${column}=$${values.push(value)}`);
    if (after) where.push(`(created_at,id)${direction}($${values.push(after[0])},$${values.push(after[1])})`);
    const rows = await select(db.pool,
      `SELECT ${columns(table)} FROM ${table} WHERE ${where.join(" AND ")} ORDER BY created_at${order},id${order} LIMIT $${values.push(limit + 1)}`, values);
    return evalPage(rows.map((row) => parse<T>(row)), limit, binding);
  };
  /**
   * Writes hold the advisory lock of what they decide on, so each read-check-write is atomic. What adds to a dataset shares
   * the dataset's lock: it waits for a delete, not for another addition.
   */
  const write = <T>(table: string, id: string, action: (client: PoolClient) => Promise<T>, shared = false) => transaction(db, action, [`${table}:${canonicalJson(id)}`], shared);
  /** False when the id is taken. `scope` is stored apart from the body so that PostgreSQL knows how many rows it fits. */
  const insert = async (client: Pick<PoolClient, "query">, table: string, row: { id: string; createdAt: string; scope: object }, fields: Record<string, string | null>, conflict = "NOTHING") => {
    const all = { id: row.id, created_at: row.createdAt, scope: canonicalJson(row.scope), ...fields }, values = Object.values(all);
    const { rowCount } = await client.query(`INSERT INTO ${table}(${Object.keys(all).join()}) VALUES(${values.map((_, index) => `$${index + 1}`).join()}) ON CONFLICT(id) DO ${conflict}`, values).catch(refuseLongId);
    return rowCount! > 0;
  };
  const update = async <T extends { id: string }>(client: PoolClient, table: string, row: T): Promise<T> => {
    await client.query(`UPDATE ${table} SET body=$1 WHERE id=$2`, [canonicalJson(row), row.id]);
    return row;
  };
  const progress = async (client: PoolClient, id: string): Promise<EvalProgress> => {
    const [row] = await select(client, `SELECT state AS body FROM ${experiments} WHERE id=$1`, [id]);
    return row ? parse<EvalProgress>(row) : evalExperimentNotFound(id);
  };
  const advance = async <T extends EvalProgress>(client: PoolClient, next: T): Promise<T> => {
    await client.query(`UPDATE ${experiments} SET state=$1 WHERE id=$2`, [stateOf(next), next.id]);
    return next;
  };
  let closed = false;
  return guardClosed<EvalStore>({
    createDataset: async (input) => {
      const row = prepareEvalDataset(input);
      return await insert(db.pool, datasets, row, { agent_id: row.agentId, body: canonicalJson(row) }) ? row : evalAlreadyExists(row.id);
    },
    getDataset: async (id, query) => find<EvalDataset>(db.pool, datasets, id, query),
    listDatasets: async (query = {}) => list<EvalDataset>(datasets, "datasets", query, { agent_id: query.agentId }, "<"),
    updateDataset: async (id, changes, query) => write(datasets, id, async (client) =>
      update(client, datasets, changeEvalDataset(await find<EvalDataset>(client, datasets, id, query) ?? evalDatasetNotFound(id), changes))),
    deleteDataset: async (id, query) => write(datasets, id, async (client) => {
      if (!await find(client, datasets, id, query)) return false;
      if ((await client.query(`SELECT 1 FROM ${experiments} WHERE dataset_id=$1 LIMIT 1`, [id])).rowCount) evalDatasetInUse(id);
      await client.query(`DELETE FROM ${cases} WHERE dataset_id=$1`, [id]);
      await client.query(`DELETE FROM ${datasets} WHERE id=$1`, [id]);
      return true;
    }),
    createCase: async (input, query) => write(datasets, input.datasetId, async (client) => {
      const row = prepareEvalCase(await find<EvalDataset>(client, datasets, input.datasetId, query) ?? evalDatasetNotFound(input.datasetId), input);
      return await insert(client, cases, row, { dataset_id: row.datasetId, body: canonicalJson(row) }) ? row : evalAlreadyExists(row.id);
    }, true),
    getCase: async (id, query) => find<EvalCase>(db.pool, cases, id, query),
    listCases: async (query) => list<EvalCase>(cases, "cases", query, { dataset_id: query.datasetId }, ">"),
    updateCase: async (id, changes, query) => write(cases, id, async (client) =>
      update(client, cases, changeEvalCase(await find<EvalCase>(client, cases, id, query) ?? evalCaseNotFound(id), changes))),
    answerCase: async (id, answers, query) => write(cases, id, async (client) =>
      update(client, cases, answerEvalCase(await find<EvalCase>(client, cases, id, query) ?? evalCaseNotFound(id), answers))),
    deleteCase: async (id, query) => write(cases, id, async (client) =>
      await find(client, cases, id, query) !== null && (await client.query(`DELETE FROM ${cases} WHERE id=$1`, [id])).rowCount! > 0),
    createExperiment: async (input) => write(datasets, input.datasetId, async (client) => {
      if (!await find(client, datasets, input.datasetId, { scope: input.scope })) evalDatasetNotFound(input.datasetId);
      const row = prepareEvalExperiment(input);
      return await insert(client, experiments, row, { dataset_id: row.datasetId, body: bodyOf(row), state: stateOf(row) }) ? row : evalAlreadyExists(row.id);
    }, true),
    getExperiment: async (id, query) => find<EvalExperiment>(db.pool, experiments, id, query),
    listExperiments: async (query) => list<EvalExperiment>(experiments, "experiments", query, { dataset_id: query.datasetId }, "<"),
    claimExperiment: async (id, version, query) => write(experiments, id, async (client) => advance(client, claimEvalExperiment(await find<EvalExperiment>(client, experiments, id, query) ?? evalExperimentNotFound(id), version))),
    renewExperiment: async (id, version) => write(experiments, id, async (client) => advance(client, renewEvalExperiment(await progress(client, id), version))),
    saveResult: async (id, version, value, replay) => write(experiments, id, async (client) => {
      const previous = await find<EvalResult>(client, results, evalResultId(id, value.caseId, value.repetition));
      const saved = saveEvalResult(await progress(client, id), version, value, replay, previous), { result } = saved;
      await insert(client, results, result, {
        experiment_id: id, status: result.status, body: canonicalJson(result), replay: saved.replay && canonicalJson(saved.replay),
      }, "UPDATE SET status=excluded.status,body=excluded.body,replay=excluded.replay");
      return { experiment: await advance(client, saved.experiment), result };
    }),
    finishExperiment: async (id, version, outcome) => write(experiments, id, async (client) => advance(client, finishEvalExperiment(await progress(client, id), version, outcome))),
    deleteExperiment: async (id, query) => write(experiments, id, async (client) => {
      if (!await find(client, experiments, id, query)) return false;
      await client.query(`DELETE FROM ${results} WHERE experiment_id=$1`, [id]);
      await client.query(`DELETE FROM ${experiments} WHERE id=$1`, [id]);
      return true;
    }),
    getResult: async (id, query) => find<EvalResult>(db.pool, results, id, query),
    listResults: async (query) => list<EvalResult>(results, "results", query, { experiment_id: query.experimentId, status: query.status }, ">"),
    getReplay: async (id) => {
      const [row] = await select(db.pool, `SELECT replay FROM ${results} WHERE id=$1`, [id]);
      return row?.replay ? immutable(row.replay) as EvalReplay : null;
    },
    close: async () => {
      closed = true;
    },
  }, () => closed, EVAL_STORE_CLOSED);
}
