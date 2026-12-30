import type { PoolClient } from "pg";
import { canonicalJson, immutable, limitOf, type Scope } from "@beavory/core";
import {
  claimGraphRun, finishGraphRun, graphAgentsAfter, graphAgentsBinding, graphRunsAfter, graphStepsAfter, graphPage, graphRunAlreadyExists, graphRunNotFound, graphStepAlreadyExists, graphRunsBinding,
  graphStepsBinding, prepareGraphRun, renewGraphRun, stepGraphRun, type GraphAgentRecord, type GraphRun, type GraphStepRecord, type GraphStore,
} from "@beavory/graph";
import { openDatabase, type PostgresqlStorageOptions } from "./database.js";
import { scopeFilter, select } from "./queries.js";
import { GRAPH_TABLE, initializeGraphSchema } from "./schema.js";
import { refuseLongId, transaction } from "./transaction.js";
import { guardClosed } from "./closed.js";

const GRAPH_STORE_CLOSED = "Graph store closed";

/** A GraphStore in the developer's PostgreSQL pool; `close()` leaves the pool open; later calls reject `Disposed`. */
export async function createPostgresqlGraphStore(options: PostgresqlStorageOptions): Promise<GraphStore> {
  const db = openDatabase(options);
  await initializeGraphSchema(db);
  const runs = db.table(GRAPH_TABLE.RUNS), steps = db.table(GRAPH_TABLE.STEPS), agents = db.table(GRAPH_TABLE.AGENTS);
  const find = async (client: Pick<PoolClient, "query">, graphId: string, runId: string, scope?: Scope) => {
    const values: unknown[] = [graphId, runId];
    const where = scopeFilter(scope, values);
    const rows = await select(client, `SELECT body FROM ${runs} WHERE graph_id=$1 AND run_id=$2 AND ${where}`, values);
    return rows[0] ? immutable(rows[0].body) as GraphRun : null;
  };
  const save = async (client: PoolClient, run: GraphRun) => {
    await client.query(`UPDATE ${runs} SET status=$1,version=$2,body=$3 WHERE graph_id=$4 AND run_id=$5`,
      [run.status, run.version, canonicalJson(run), run.graphId, run.runId]);
    return run;
  };
  const saveAgents = async (client: PoolClient, records: readonly GraphAgentRecord[]) => {
    for (const record of records)
      await client.query(`INSERT INTO ${agents}(graph_id,run_id,step_index,started_at,id,body) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(graph_id,run_id,step_index,id) DO UPDATE SET started_at=excluded.started_at,body=excluded.body`,
        [record.graphId, record.runId, record.step, record.stream.startedAt, record.id, canonicalJson(record)]);
  };
  // Writes to one run hold its advisory lock, so each read-check-write is atomic.
  const write = <T>(graphId: string, runId: string, action: (client: PoolClient) => Promise<T>) =>
    transaction(db, action, [GRAPH_TABLE.RUNS + ":" + canonicalJson([graphId, runId])]);
  let closed = false;
  return guardClosed<GraphStore>({
    create: async (input) => {
      const run = prepareGraphRun(input);
      const { rowCount } = await db.pool.query(
        `INSERT INTO ${runs}(graph_id,run_id,status,version,created_at,body) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [run.graphId, run.runId, run.status, run.version, run.createdAt, canonicalJson(run)]).catch(refuseLongId);
      return rowCount ? run : graphRunAlreadyExists(run.runId);
    },
    claim: async (graphId, runId, version, query) => write(graphId, runId, async (client) =>
      save(client, claimGraphRun(await find(client, graphId, runId, query?.scope) ?? graphRunNotFound(runId), version))),
    renew: async (graphId, runId, version) => write(graphId, runId, async (client) =>
      save(client, renewGraphRun(await find(client, graphId, runId) ?? graphRunNotFound(runId), version))),
    step: async (graphId, runId, version, entry) => write(graphId, runId, async (client) => {
      const next = stepGraphRun(await find(client, graphId, runId) ?? graphRunNotFound(runId), version, entry);
      const stored = await client.query(`SELECT 1 FROM ${steps} WHERE graph_id=$1 AND run_id=$2 AND step_index=$3`, [graphId, runId, next.step.index]);
      if (stored.rowCount) graphStepAlreadyExists(runId, next.step.index);
      await client.query(`INSERT INTO ${steps}(graph_id,run_id,step_index,body) VALUES($1,$2,$3,$4)`,
        [graphId, runId, next.step.index, canonicalJson(next.step)]);
      await saveAgents(client, next.agents);
      return save(client, next.run);
    }),
    finish: async (graphId, runId, version, outcome) => write(graphId, runId, async (client) => {
      const next = finishGraphRun(await find(client, graphId, runId) ?? graphRunNotFound(runId), version, outcome);
      await saveAgents(client, next.agents);
      return save(client, next.run);
    }),
    get: async (graphId, runId, query) => find(db.pool, graphId, runId, query?.scope),
    list: async (query) => {
      const limit = limitOf(query.limit);
      const binding = graphRunsBinding(query);
      const after = graphRunsAfter(query, binding);
      const values: unknown[] = [query.graphId];
      let where = `graph_id=$1 AND ${scopeFilter(query.scope, values)}`;
      if (query.status) { values.push(query.status); where += ` AND status=$${values.length}`; }
      if (after) { values.push(after[0], after[1]); where += ` AND (created_at,run_id)<($${values.length - 1},$${values.length})`; }
      values.push(limit + 1);
      const rows = await select(db.pool,
        `SELECT body FROM ${runs} WHERE ${where} ORDER BY created_at DESC,run_id DESC LIMIT $${values.length}`, values);
      return graphPage(rows.map((row) => immutable(row.body) as GraphRun), limit, binding, (run) => [run.createdAt, run.runId]);
    },
    steps: async (graphId, runId, query = {}) => {
      const limit = limitOf(query.limit);
      const binding = graphStepsBinding(graphId, runId, query.scope);
      const after = graphStepsAfter(query, binding);
      return transaction(db, async (client) => {
        if (!await find(client, graphId, runId, query.scope)) return { items: [], nextCursor: null };
        const { rows } = await client.query(
          `SELECT body FROM ${steps} WHERE graph_id=$1 AND run_id=$2 AND step_index>$3 ORDER BY step_index LIMIT $4`,
          [graphId, runId, after ?? -1, limit + 1]);
        return graphPage(rows.map((row) => immutable(row.body) as GraphStepRecord), limit, binding, (step) => step.index);
      });
    },
    agents: async (graphId, runId, query = {}) => {
      const limit = limitOf(query.limit);
      const binding = graphAgentsBinding(graphId, runId, query.scope);
      const after = graphAgentsAfter(query, binding);
      return transaction(db, async (client) => {
        if (!await find(client, graphId, runId, query.scope)) return { items: [], nextCursor: null };
        const { rows } = await client.query(
          `SELECT body FROM ${agents} WHERE graph_id=$1 AND run_id=$2${after ? " AND (step_index,started_at,id)>($4,$5,$6)" : ""} ORDER BY step_index,started_at,id LIMIT $3`,
          [graphId, runId, limit + 1, ...(after ?? [])]);
        return graphPage(rows.map((row) => immutable(row.body) as GraphAgentRecord), limit, binding, (agent) => [agent.step, agent.stream.startedAt, agent.id]);
      });
    },
    delete: async (graphId, runId, query) => write(graphId, runId, async (client) => {
      if (!await find(client, graphId, runId, query?.scope)) return false;
      await client.query(`DELETE FROM ${agents} WHERE graph_id=$1 AND run_id=$2`, [graphId, runId]);
      await client.query(`DELETE FROM ${steps} WHERE graph_id=$1 AND run_id=$2`, [graphId, runId]);
      await client.query(`DELETE FROM ${runs} WHERE graph_id=$1 AND run_id=$2`, [graphId, runId]);
      return true;
    }),
    close: async () => {
      closed = true;
    },
  }, () => closed, GRAPH_STORE_CLOSED);
}
