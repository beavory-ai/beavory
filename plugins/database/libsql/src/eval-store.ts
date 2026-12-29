import { canonicalJson, immutable, limitOf, type Page, type PageOptions, type StateQuery } from "@beavory/core";
import {
  answerEvalCase, changeEvalCase, changeEvalDataset, claimEvalExperiment, evalAfter, evalAlreadyExists, evalBinding, evalCaseNotFound, evalDatasetInUse, evalDatasetNotFound,
  evalExperimentNotFound, evalPage, evalResultId, finishEvalExperiment, prepareEvalCase, prepareEvalDataset, prepareEvalExperiment, renewEvalExperiment, saveEvalResult,
  type EvalCase, type EvalDataset, type EvalExperiment, type EvalProgress, type EvalReplay, type EvalResult, type EvalStore,
} from "@beavory/evals";
import { openDatabase, type LibsqlStorageOptions, type SQLInputValue } from "./database.js";
import { scopePredicate } from "./queries.js";
import { EVAL_TABLE, initializeEvalSchema } from "./schema.js";
import { transaction } from "./transaction.js";
import { guardClosed } from "./closed.js";

const EVAL_STORE_CLOSED = "Eval store closed";

/** An experiment is stored in two parts: `body` is written once, and a result reads and writes only `state`. */
const bodyOf = ({ status, version, leaseExpiresAt, summary, error, updatedAt, endedAt, ...body }: EvalExperiment): string => canonicalJson(body);
const stateOf = ({ id, scope, status, version, leaseExpiresAt, summary, error, updatedAt, endedAt }: EvalProgress): string =>
  canonicalJson({ id, scope, status, version, leaseExpiresAt, summary, error, updatedAt, endedAt });
type Lists = Parameters<typeof evalBinding>[0];
type Row = { body: string; state?: string };

/** An EvalStore in the developer's libSQL database; `close()` leaves the connection open; later calls reject `Disposed`. */
export async function createLibsqlEvalStore(options: LibsqlStorageOptions): Promise<EvalStore> {
  const db = openDatabase(options);
  await initializeEvalSchema(db);
  const datasets = db.prefix + EVAL_TABLE.DATASETS, cases = db.prefix + EVAL_TABLE.CASES, results = db.prefix + EVAL_TABLE.RESULTS;
  const experiments = db.prefix + EVAL_TABLE.EXPERIMENTS, progress = db.prefix + EVAL_TABLE.PROGRESS;
  const from = (table: string) => table === experiments ? `r.body,p.body AS state FROM ${table} r JOIN ${progress} p ON p.id=r.id` : `r.body FROM ${table} r`;
  const parse = <T>({ body, state }: Row): T => immutable({ ...JSON.parse(body), ...(state ? JSON.parse(state) : {}) }) as T;
  const find = <T>(table: string, id: string, query?: StateQuery): T | null => {
    const scope = scopePredicate(query?.scope, "r.body");
    const row = db.prepare(`SELECT ${from(table)} WHERE r.id=? AND ${scope.sql}`).get(id, ...scope.values) as Row | undefined;
    return row ? parse<T>(row) : null;
  };
  /** `direction`: `>` lists oldest first, `<` newest first. */
  const list = async <T extends { id: string; createdAt: string }>(
    table: string, name: Lists, query: StateQuery & PageOptions, equal: Record<string, string | undefined>, direction: ">" | "<",
  ): Promise<Page<T>> => {
    const limit = limitOf(query.limit), binding = evalBinding(name, query), after = evalAfter(query, binding), scope = scopePredicate(query.scope, "r.body");
    const where = [scope.sql], values: SQLInputValue[] = [...scope.values], order = direction === ">" ? "" : " DESC";
    for (const [column, value] of Object.entries(equal)) if (value !== undefined) { where.push(`r.${column}=?`); values.push(value); }
    if (after) { where.push(`(r.created_at,r.id)${direction}(?,?)`); values.push(...after); }
    const rows = db.prepare(`SELECT ${from(table)} WHERE ${where.join(" AND ")} ORDER BY r.created_at${order},r.id${order} LIMIT ?`).all(...values, limit + 1) as Row[];
    return evalPage(rows.map((row) => parse<T>(row)), limit, binding);
  };
  const update = <T extends { id: string }>(table: string, row: T): T => {
    db.prepare(`UPDATE ${table} SET body=? WHERE id=?`).run(canonicalJson(row), row.id);
    return row;
  };
  const progressOf = (id: string): EvalProgress => {
    const row = db.prepare(`SELECT body FROM ${progress} WHERE id=?`).get(id) as Row | undefined;
    return row ? parse<EvalProgress>(row) : evalExperimentNotFound(id);
  };
  const advance = <T extends EvalProgress>(next: T): T => {
    db.prepare(`UPDATE ${progress} SET body=? WHERE id=?`).run(stateOf(next), next.id);
    return next;
  };
  let closed = false;
  return guardClosed<EvalStore>({
    createDataset: async (input) => {
      const row = prepareEvalDataset(input);
      const { changes } = db.prepare(`INSERT INTO ${datasets}(id,agent_id,created_at,body) VALUES(?,?,?,?) ON CONFLICT DO NOTHING`).run(row.id, row.agentId, row.createdAt, canonicalJson(row));
      return changes ? row : evalAlreadyExists(row.id);
    },
    getDataset: async (id, query) => find<EvalDataset>(datasets, id, query),
    listDatasets: async (query = {}) => list<EvalDataset>(datasets, "datasets", query, { agent_id: query.agentId }, "<"),
    updateDataset: async (id, changes, query) =>
      transaction(db, () => update(datasets, changeEvalDataset(find<EvalDataset>(datasets, id, query) ?? evalDatasetNotFound(id), changes))),
    deleteDataset: async (id, query) => transaction(db, () => {
      if (!find(datasets, id, query)) return false;
      if (db.prepare(`SELECT 1 FROM ${experiments} WHERE dataset_id=? LIMIT 1`).get(id)) evalDatasetInUse(id);
      db.prepare(`DELETE FROM ${cases} WHERE dataset_id=?`).run(id);
      db.prepare(`DELETE FROM ${datasets} WHERE id=?`).run(id);
      return true;
    }),
    createCase: async (input, query) => transaction(db, () => {
      const row = prepareEvalCase(find<EvalDataset>(datasets, input.datasetId, query) ?? evalDatasetNotFound(input.datasetId), input);
      const { changes } = db.prepare(`INSERT INTO ${cases}(id,dataset_id,created_at,body) VALUES(?,?,?,?) ON CONFLICT DO NOTHING`).run(row.id, row.datasetId, row.createdAt, canonicalJson(row));
      return changes ? row : evalAlreadyExists(row.id);
    }),
    getCase: async (id, query) => find<EvalCase>(cases, id, query),
    listCases: async (query) => list<EvalCase>(cases, "cases", query, { dataset_id: query.datasetId }, ">"),
    updateCase: async (id, changes, query) => transaction(db, () => update(cases, changeEvalCase(find<EvalCase>(cases, id, query) ?? evalCaseNotFound(id), changes))),
    answerCase: async (id, answers, query) => transaction(db, () => update(cases, answerEvalCase(find<EvalCase>(cases, id, query) ?? evalCaseNotFound(id), answers))),
    deleteCase: async (id, query) => transaction(db, () => find(cases, id, query) !== null && db.prepare(`DELETE FROM ${cases} WHERE id=?`).run(id).changes > 0),
    createExperiment: async (input) => transaction(db, () => {
      if (!find(datasets, input.datasetId, { scope: input.scope })) evalDatasetNotFound(input.datasetId);
      const row = prepareEvalExperiment(input);
      const { changes } = db.prepare(`INSERT INTO ${experiments}(id,dataset_id,created_at,body) VALUES(?,?,?,?) ON CONFLICT DO NOTHING`).run(row.id, row.datasetId, row.createdAt, bodyOf(row));
      if (!changes) evalAlreadyExists(row.id);
      db.prepare(`INSERT INTO ${progress}(id,body) VALUES(?,?)`).run(row.id, stateOf(row));
      return row;
    }),
    getExperiment: async (id, query) => find<EvalExperiment>(experiments, id, query),
    listExperiments: async (query) => list<EvalExperiment>(experiments, "experiments", query, { dataset_id: query.datasetId }, "<"),
    claimExperiment: async (id, version, query) => transaction(db, () => advance(claimEvalExperiment(find<EvalExperiment>(experiments, id, query) ?? evalExperimentNotFound(id), version))),
    renewExperiment: async (id, version) => transaction(db, () => advance(renewEvalExperiment(progressOf(id), version))),
    saveResult: async (id, version, value, replay) => transaction(db, () => {
      const previous = find<EvalResult>(results, evalResultId(id, value.caseId, value.repetition));
      const saved = saveEvalResult(progressOf(id), version, value, replay, previous), { result } = saved;
      db.prepare(`INSERT INTO ${results}(id,experiment_id,status,created_at,body,replay) VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status,body=excluded.body,replay=excluded.replay`)
        .run(result.id, id, result.status, result.createdAt, canonicalJson(result), saved.replay && canonicalJson(saved.replay));
      return { experiment: advance(saved.experiment), result };
    }),
    finishExperiment: async (id, version, outcome) => transaction(db, () => advance(finishEvalExperiment(progressOf(id), version, outcome))),
    deleteExperiment: async (id, query) => transaction(db, () => {
      if (!find(experiments, id, query)) return false;
      db.prepare(`DELETE FROM ${results} WHERE experiment_id=?`).run(id);
      for (const table of [progress, experiments]) db.prepare(`DELETE FROM ${table} WHERE id=?`).run(id);
      return true;
    }),
    getResult: async (id, query) => find<EvalResult>(results, id, query),
    listResults: async (query) => list<EvalResult>(results, "results", query, { experiment_id: query.experimentId, status: query.status }, ">"),
    getReplay: async (id) => {
      const row = db.prepare(`SELECT replay FROM ${results} WHERE id=?`).get(id) as { replay: string | null } | undefined;
      return row?.replay ? immutable(JSON.parse(row.replay)) as EvalReplay : null;
    },
    close: async () => {
      closed = true;
    },
  }, () => closed, EVAL_STORE_CLOSED);
}
