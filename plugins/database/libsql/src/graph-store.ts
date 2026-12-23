import { canonicalJson, immutable, limitOf, type Scope } from "@tessar/core";
import {
  claimGraphRun, finishGraphRun, graphRunsAfter, graphStepsAfter, graphPage, graphRunAlreadyExists, graphRunNotFound, graphStepAlreadyExists, graphRunsBinding,
  graphStepsBinding, prepareGraphRun, renewGraphRun, stepGraphRun, type GraphRun, type GraphStepRecord, type GraphStore,
} from "@tessar/graph";
import { openDatabase, type LibsqlStorageOptions, type SQLInputValue } from "./database.js";
import { scopePredicate } from "./queries.js";
import { GRAPH_TABLE, initializeGraphSchema } from "./schema.js";
import { transaction } from "./transaction.js";
import { guardClosed } from "./closed.js";

const GRAPH_STORE_CLOSED = "Graph store closed";

/** A GraphStore in the developer's libSQL database; `close()` leaves the connection open; later calls reject `Disposed`. */
export async function createLibsqlGraphStore(options: LibsqlStorageOptions): Promise<GraphStore> {
  const db = openDatabase(options);
  await initializeGraphSchema(db);
  const runs = `${db.prefix}tessar_${GRAPH_TABLE.RUNS}`, steps = `${db.prefix}tessar_${GRAPH_TABLE.STEPS}`;
  const parse = <T>(row: { body: string } | undefined): T | null => (row ? immutable(JSON.parse(row.body)) as T : null);
  const find = (graphId: string, runId: string, scope?: Scope) => {
    const where = scopePredicate(scope);
    return parse<GraphRun>(db.prepare(`SELECT body FROM ${runs} WHERE graph_id=? AND run_id=? AND ${where.sql}`)
      .get(graphId, runId, ...where.values) as { body: string } | undefined);
  };
  const save = (run: GraphRun) => {
    db.prepare(`UPDATE ${runs} SET status=?,version=?,body=? WHERE graph_id=? AND run_id=?`)
      .run(run.status, run.version, canonicalJson(run), run.graphId, run.runId);
    return run;
  };
  let closed = false;
  return guardClosed<GraphStore>({
    create: async (input) => {
      const run = prepareGraphRun(input);
      const result = db.prepare(`INSERT INTO ${runs}(graph_id,run_id,status,version,created_at,body) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
        .run(run.graphId, run.runId, run.status, run.version, run.createdAt, canonicalJson(run));
      return result.changes ? run : graphRunAlreadyExists(run.runId);
    },
    claim: async (graphId, runId, version, query) =>
      transaction(db, () => save(claimGraphRun(find(graphId, runId, query?.scope) ?? graphRunNotFound(runId), version))),
    renew: async (graphId, runId, version) =>
      transaction(db, () => save(renewGraphRun(find(graphId, runId) ?? graphRunNotFound(runId), version))),
    step: async (graphId, runId, version, entry) => transaction(db, () => {
      const next = stepGraphRun(find(graphId, runId) ?? graphRunNotFound(runId), version, entry);
      if (db.prepare(`SELECT 1 FROM ${steps} WHERE graph_id=? AND run_id=? AND step_index=?`).get(graphId, runId, next.step.index))
        graphStepAlreadyExists(runId, next.step.index);
      db.prepare(`INSERT INTO ${steps}(graph_id,run_id,step_index,body) VALUES(?,?,?,?)`)
        .run(graphId, runId, next.step.index, canonicalJson(next.step));
      return save(next.run);
    }),
    finish: async (graphId, runId, version, outcome) =>
      transaction(db, () => save(finishGraphRun(find(graphId, runId) ?? graphRunNotFound(runId), version, outcome))),
    get: async (graphId, runId, query) => find(graphId, runId, query?.scope),
    list: async (query) => {
      const limit = limitOf(query.limit);
      const binding = graphRunsBinding(query);
      const after = graphRunsAfter(query, binding);
      const scope = scopePredicate(query.scope);
      const values: SQLInputValue[] = [query.graphId, ...scope.values];
      let where = `graph_id=? AND ${scope.sql}`;
      if (query.status) { where += " AND status=?"; values.push(query.status); }
      if (after) { where += " AND (created_at<? OR (created_at=? AND run_id<?))"; values.push(after[0], after[0], after[1]); }
      const rows = db.prepare(`SELECT body FROM ${runs} WHERE ${where} ORDER BY created_at DESC,run_id DESC LIMIT ?`)
        .all(...values, limit + 1) as { body: string }[];
      return graphPage(rows.map((row) => parse<GraphRun>(row)!), limit, binding, (run) => [run.createdAt, run.runId]);
    },
    steps: async (graphId, runId, query = {}) => {
      const limit = limitOf(query.limit);
      const binding = graphStepsBinding(graphId, runId, query.scope);
      const after = graphStepsAfter(query, binding);
      return transaction(db, () => {
        if (!find(graphId, runId, query.scope)) return { items: [], nextCursor: null };
        const rows = db.prepare(`SELECT body FROM ${steps} WHERE graph_id=? AND run_id=? AND step_index>? ORDER BY step_index LIMIT ?`)
          .all(graphId, runId, after ?? -1, limit + 1) as { body: string }[];
        return graphPage(rows.map((row) => parse<GraphStepRecord>(row)!), limit, binding, (step) => step.index);
      }, "read");
    },
    delete: async (graphId, runId, query) => transaction(db, () => {
      if (!find(graphId, runId, query?.scope)) return false;
      db.prepare(`DELETE FROM ${steps} WHERE graph_id=? AND run_id=?`).run(graphId, runId);
      db.prepare(`DELETE FROM ${runs} WHERE graph_id=? AND run_id=?`).run(graphId, runId);
      return true;
    }),
    close: async () => {
      closed = true;
    },
  }, () => closed, GRAPH_STORE_CLOSED);
}
