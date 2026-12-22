import { MongoServerError, type ClientSession, type Filter } from "mongodb";
import { canonicalJson, limitOf, type Scope } from "@tessar/core";
import {
  claimGraphRun, finishGraphRun, graphRunsAfter, graphStepsAfter, graphPage, graphRunAlreadyExists, graphRunNotFound, graphStepAlreadyExists, graphRunsBinding,
  graphStepsBinding, prepareGraphRun, renewGraphRun, stepGraphRun, type GraphRun, type GraphStepRecord, type GraphStore,
} from "@tessar/graph";
import { openDatabase, type MongoDBStorageOptions } from "./database.js";
import { decode, scopeFilter, scopeTokens, SIMPLE_COLLATION, type Row } from "./queries.js";
import { MONGO_ERROR_CODE } from "./error-codes.js";
import { initializeGraphSchema } from "./schema.js";
import { transaction } from "./transaction.js";
import { guardClosed } from "./closed.js";

const GRAPH_STORE_CLOSED = "Graph store closed";

/** A GraphStore in the developer's MongoDB database; `close()` leaves the client open; later calls reject `Disposed`. */
export async function createMongoDBGraphStore(options: MongoDBStorageOptions): Promise<GraphStore> {
  const db = openDatabase(options);
  const { runs, steps } = await initializeGraphSchema(db);
  const runKey = (graphId: string, runId: string) => canonicalJson([graphId, runId]);
  const find = async (graphId: string, runId: string, scope?: Scope, session?: ClientSession) =>
    decode<GraphRun>(await runs.findOne({ _id: runKey(graphId, runId), ...scopeFilter(scope) }, { session, collation: SIMPLE_COLLATION }));
  const save = async (run: GraphRun, session: ClientSession) => {
    await runs.updateOne({ _id: runKey(run.graphId, run.runId) },
      { $set: { status: run.status, version: run.version, body: canonicalJson(run) } }, { session, collation: SIMPLE_COLLATION });
    return run;
  };
  // A snapshot transaction makes each read-check-write atomic: a concurrent write to the run aborts and retries it.
  let closed = false;
  return guardClosed<GraphStore>({
    create: async (input) => {
      const run = prepareGraphRun(input);
      try {
        await runs.insertOne({
          _id: runKey(run.graphId, run.runId), graphId: run.graphId, runId: run.runId, status: run.status, version: run.version,
          sortDate: run.createdAt, scopeTokens: scopeTokens(run.scope), body: canonicalJson(run),
        });
      } catch (error) {
        if (error instanceof MongoServerError && error.code === MONGO_ERROR_CODE.DUPLICATE_KEY) graphRunAlreadyExists(run.runId);
        throw error;
      }
      return run;
    },
    claim: async (graphId, runId, version, query) => transaction(db, async (session) =>
      save(claimGraphRun(await find(graphId, runId, query?.scope, session) ?? graphRunNotFound(runId), version), session)),
    renew: async (graphId, runId, version) => transaction(db, async (session) =>
      save(renewGraphRun(await find(graphId, runId, undefined, session) ?? graphRunNotFound(runId), version), session)),
    step: async (graphId, runId, version, entry) => transaction(db, async (session) => {
      const next = stepGraphRun(await find(graphId, runId, undefined, session) ?? graphRunNotFound(runId), version, entry);
      const id = canonicalJson([graphId, runId, next.step.index]);
      if (await steps.findOne({ _id: id }, { session, projection: { _id: 1 }, collation: SIMPLE_COLLATION })) graphStepAlreadyExists(runId, next.step.index);
      await steps.insertOne({
        _id: id, graphId, runId, index: next.step.index, body: canonicalJson(next.step),
      }, { session });
      return save(next.run, session);
    }),
    finish: async (graphId, runId, version, outcome) => transaction(db, async (session) =>
      save(finishGraphRun(await find(graphId, runId, undefined, session) ?? graphRunNotFound(runId), version, outcome), session)),
    get: async (graphId, runId, query) => find(graphId, runId, query?.scope),
    list: async (query) => {
      const limit = limitOf(query.limit);
      const binding = graphRunsBinding(query);
      const after = graphRunsAfter(query, binding);
      const filter: Filter<Row> = { graphId: query.graphId, ...scopeFilter(query.scope) };
      if (query.status) filter.status = query.status;
      if (after) filter.$or = [{ sortDate: { $lt: after[0] } }, { sortDate: after[0], runId: { $lt: after[1] } }];
      const rows = await runs.find(filter, { collation: SIMPLE_COLLATION })
        .sort({ sortDate: -1, runId: -1 }).limit(limit + 1).toArray();
      return graphPage(rows.map((row) => decode<GraphRun>(row)!), limit, binding, (run) => [run.createdAt, run.runId]);
    },
    steps: async (graphId, runId, query = {}) => {
      const limit = limitOf(query.limit);
      const binding = graphStepsBinding(graphId, runId, query.scope);
      const after = graphStepsAfter(query, binding);
      return transaction(db, async (session) => {
        if (!await find(graphId, runId, query.scope, session)) return { items: [], nextCursor: null };
        const rows = await steps.find({ graphId, runId, index: { $gt: after ?? -1 } }, { session, collation: SIMPLE_COLLATION })
          .sort({ index: 1 }).limit(limit + 1).toArray();
        return graphPage(rows.map((row) => decode<GraphStepRecord>(row)!), limit, binding, (step) => step.index);
      });
    },
    delete: async (graphId, runId, query) => transaction(db, async (session) => {
      if (!await find(graphId, runId, query?.scope, session)) return false;
      await steps.deleteMany({ graphId, runId }, { session, collation: SIMPLE_COLLATION });
      await runs.deleteOne({ _id: runKey(graphId, runId) }, { session, collation: SIMPLE_COLLATION });
      return true;
    }),
    close: async () => {
      closed = true;
    },
  }, () => closed, GRAPH_STORE_CLOSED);
}
