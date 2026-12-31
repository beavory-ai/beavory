import { HTTP_STATUS, ID_HEADER } from "./protocol.js";

type Schema = Record<string, unknown>;
const object: Schema = { type: "object", additionalProperties: true };
const string: Schema = { type: "string" };
const nullableString: Schema = { type: ["string", "null"] };
const nullableObject: Schema = { type: ["object", "null"] };
const positiveInteger: Schema = { type: "integer", minimum: 1 };
const ref = (name: string): Schema => ({ $ref: "#/components/schemas/" + name });
const array = (items: Schema): Schema => ({ type: "array", items });
const GRAPH_RUN = /^\/api\/graphs\/:graphId\/(run|stream)$/;
const GRAPH_ABORT = /^\/api\/graphs\/:graphId\/runs\/:runId\/abort$/;
const GRAPH_STREAM = /^\/api\/graphs\/:graphId\/stream$/;
const WRITE_METHODS: readonly string[] = ["POST", "PUT", "PATCH"];
const shape = (properties: Record<string, Schema>, required: string[] = []): Schema => ({ type: "object", properties, required, additionalProperties: false });

const schemas: Record<string, Schema> = {
  ModelRef: shape({ providerId: string, modelId: string, connectionId: string }, ["providerId", "modelId"]),
  Message: {
    type: "object", required: ["schemaVersion", "id", "role", "content"], properties: {
      schemaVersion: { const: 1 }, id: string, role: { enum: ["system", "user", "assistant", "tool"] }, content: array(object),
    }, additionalProperties: true
  },
  Input: { anyOf: [string, ref("Message"), array(ref("Message"))] },
  ErrorInfo: {
    type: "object", required: ["source", "name", "code", "message", "retryable"], properties: {
      source: { enum: ["beavory", "provider", "plugin", "tool", "storage", "application"] }, name: string, code: string,
      message: string, retryable: { type: "boolean" }, details: object,
    }, additionalProperties: true
  },
  Error: shape({ error: ref("ErrorInfo") }, ["error"]),
  Page: { type: "object", properties: { items: array(object), nextCursor: { type: ["string", "null"] } }, required: ["items"], additionalProperties: true },
  State: {
    type: "object", required: ["status", "messages"], properties: {
      status: string, threadId: nullableString, streamId: nullableString, messages: array(ref("Message")),
      currentMessage: { anyOf: [ref("Message"), { type: "null" }] }, tools: array(object), interrupt: nullableObject,
      output: {}, usage: object, reason: nullableString, queuedInputs: { type: "integer", minimum: 0 },
      error: { anyOf: [ref("ErrorInfo"), { type: "null" }] },
    }, additionalProperties: true
  },
  ExecutionReceipt: shape({ streamId: string, threadId: string }, ["streamId", "threadId"]),
  Outcome: {
    type: "object", properties: {
      threadId: string, streamId: string, status: string, reason: nullableString, startedAt: string, endedAt: nullableString,
      messages: array(ref("Message")), text: string, tools: array(object), output: {}, usage: object, interrupt: nullableObject,
      error: { anyOf: [ref("ErrorInfo"), { type: "null" }] }
    }, required: ["threadId", "streamId", "status", "reason", "startedAt", "endedAt", "messages", "text", "tools", "output", "usage", "interrupt", "error"],
    additionalProperties: true
  },
  GraphOutcome: {
    type: "object", properties: {
      graphId: string, runId: string, status: { enum: ["completed", "suspended", "stopped", "failed", "cancelled"] }, reason: nullableString, state: object,
      interrupts: array(object), error: { anyOf: [ref("ErrorInfo"), { type: "null" }] }, startedAt: string, endedAt: nullableString,
    }, required: ["graphId", "runId", "status", "reason", "state", "interrupts", "error", "startedAt", "endedAt"], additionalProperties: true
  },
};

/** AgentCallOptions as JSON (`outputJsonSchema` for `outputSchema`): Sessions own `id` and `scope`; continuations take no `id`. */
const sessionOptions: Record<string, Schema> = { model: { anyOf: [string, ref("ModelRef")] }, modelOptions: object, context: object, limits: object, disabledTools: array(string), outputJsonSchema: object };
const continuationOptions: Record<string, Schema> = { ...sessionOptions, scope: object };
const tool = shape({
  name: string, description: string, inputJsonSchema: object, outputJsonSchema: object, progressJsonSchema: object,
  contextJsonSchema: object, payloadJsonSchema: object, responseJsonSchema: object,
}, ["name", "description", "inputJsonSchema", "responseJsonSchema"]);
const plugin = shape({
  id: string, version: positiveInteger, attached: { type: "boolean" }, tools: array(tool),
  hooks: array(shape({ event: string, kind: string }, ["event", "kind"])), capabilities: array(shape({ kind: string, id: string }, ["kind", "id"])),
}, ["id", "version", "attached", "tools", "hooks", "capabilities"]);
const agent = { type: "object", properties: { id: string, model: ref("ModelRef"), contextJsonSchema: nullableObject, links: object }, required: ["id", "model", "contextJsonSchema", "links"], additionalProperties: true };
/** Ids sent before the first event, percent-encoded. */
const idHeader = (description: string): Schema => ({ description, schema: string });
const AGENT_STREAM_HEADERS = { [ID_HEADER.STREAM_ID]: idHeader("The execution's stream id"), [ID_HEADER.THREAD_ID]: idHeader("The execution's Thread id") };
const STATE_STREAM_HEADERS = { [ID_HEADER.THREAD_ID]: idHeader("The selected Thread's id, when one is selected") };
const GRAPH_STREAM_HEADERS = { [ID_HEADER.RUN_ID]: idHeader("The run's id") };
/** GraphCallOptions as JSON; a resume or recover names its run in `resume.runId` or `recover.runId`. */
const graphResumeOptions: Record<string, Schema> = { maxSteps: positiveInteger, scope: object, context: object };
const graphAnswer = shape({ interrupt: shape({ id: string }, ["id"]), value: {} }, ["interrupt", "value"]);
const modelSelection: Schema = { anyOf: [string, ref("ModelRef")] };
const evalContent: Record<string, Schema> = {
  input: { anyOf: [string, array(ref("Message"))] }, context: nullableObject, toolResults: array(object), approvals: array(object), expected: object, metadata: nullableObject,
};
const evalDataset: Record<string, Schema> = { description: nullableString, scorers: array(string) };
const evalContinue: Record<string, Schema> = { model: modelSelection, concurrency: { ...positiveInteger, maximum: 100 }, scope: object };
const EVALS = /^\/api\/evals\//;
const EVAL_SCORES = "/api/evals/scores", EVAL_SCORERS = "/api/evals/scorers";
const EVAL_DATASETS = "/api/evals/datasets", EVAL_DATASET = EVAL_DATASETS + "/:datasetId", EVAL_EXPERIMENT = "/api/evals/experiments/:experimentId";
/** The bodies of the evals routes. A POST with `creates` answers 201; the other writes answer 200 with what they changed. */
const evalWrites: Record<string, { body: Schema; creates?: boolean }> = {
  ["POST " + EVAL_DATASETS]: { body: shape({ id: string, agentId: string, ...evalDataset, scope: object }, ["agentId"]), creates: true },
  ["PATCH " + EVAL_DATASET]: { body: shape({ ...evalDataset, scope: object }) },
  [`POST ${EVAL_DATASET}/cases`]: { body: shape({ id: string, ...evalContent, scope: object }, ["input"]), creates: true },
  [`POST ${EVAL_DATASET}/cases/from-run`]: { body: shape({ streamId: string, scope: object }, ["streamId"]), creates: true },
  "PATCH /api/evals/cases/:caseId": { body: shape({ ...evalContent, scope: object }) },
  [`POST ${EVAL_DATASET}/experiments`]: { body: shape({ ...evalContinue, modelOptions: object, instructions: { anyOf: [string, object] }, repeat: { ...positiveInteger, maximum: 1000 } }), creates: true },
  [`POST ${EVAL_EXPERIMENT}/answer`]: { body: shape({ resultId: string, answers: array(object), ...evalContinue }, ["resultId", "answers"]) },
  [`POST ${EVAL_EXPERIMENT}/continue`]: { body: shape(evalContinue) },
  [`POST ${EVAL_EXPERIMENT}/cancel`]: { body: shape({ scope: object }) },
  "POST /api/evals/feedback": { body: shape({ streamId: string, score: { type: "number", minimum: 0, maximum: 1 }, comment: { type: "string", maxLength: 2000 }, scope: object }, ["streamId", "score"]), creates: true },
};
const signal: Record<string, Schema> = { content: {}, persist: { type: "boolean" }, tagName: string, attributes: object, metadata: object };

function requestSchema(path: string, method: string): Schema | undefined {
  const evalWrite = evalWrites[`${method} ${path}`];
  if (evalWrite) return evalWrite.body;
  const scoped = { id: string, scope: object, metadata: object };
  if (GRAPH_RUN.test(path)) return {
    oneOf: [
      shape({ input: {}, options: shape({ runId: string, ...graphResumeOptions }), callId: string }, ["input"]),
      shape({ resume: shape({ runId: string, answers: array(graphAnswer) }, ["runId", "answers"]), options: shape(graphResumeOptions), callId: string }, ["resume"]),
      shape({ recover: shape({ runId: string }, ["runId"]), options: shape(graphResumeOptions), callId: string }, ["recover"]),
    ]
  };
  if (GRAPH_ABORT.test(path) || path.endsWith("/calls/:callId/abort")) return shape({ reason: string, scope: object });
  if (/\/agents\/:agentId\/(generate|stream)$/.test(path)) return {
    oneOf: [
      shape({ input: ref("Input"), options: shape({ id: string, ...continuationOptions }), callId: string }, ["input"]),
      shape({ resume: shape({ interrupt: shape({ id: string, threadId: string }, ["id", "threadId"]), value: {} }, ["interrupt", "value"]), options: shape(continuationOptions), callId: string }, ["resume"]),
      shape({ recover: shape({ threadId: string, streamId: string }, ["threadId", "streamId"]), options: shape(continuationOptions), callId: string }, ["recover"]),
    ]
  };
  if (/\/agents\/:agentId\/signals$/.test(path)) return shape({ streamId: string, threadId: string, scope: object, ...signal }, ["content"]);
  if (path.endsWith("/signals")) return shape(signal, ["content"]);
  if (path.endsWith("/sessions")) return shape({ ...scoped, model: { anyOf: [string, ref("ModelRef")] }, threadId: string });
  if (path.endsWith("/follow-up")) return shape({ input: ref("Input"), options: shape(sessionOptions) }, ["input"]);
  if (path.endsWith("/resume")) return shape({ interrupt: shape({ id: string }, ["id"]), value: {}, options: shape(sessionOptions) }, ["interrupt", "value"]);
  if (path.endsWith("/recover")) return shape({ streamId: string, options: shape(sessionOptions) }, ["streamId"]);
  if (/\/agents\/:agentId\/streams\/:streamId\/abort$/.test(path)) return shape({ reason: string, scope: object });
  if (path.endsWith("/abort")) return shape({ reason: string, streamId: string });
  if (path.endsWith("/model")) return shape({ model: { anyOf: [string, ref("ModelRef")] }, modelOptions: object }, ["model"]);
  if (path.endsWith("/model/effort")) return shape({ level: string }, ["level"]);
  if (path.endsWith("/threads")) return shape({ id: string, title: string, messages: array(ref("Message")), metadata: object });
  if (path.endsWith("/thread")) return shape({ threadId: string }, ["threadId"]);
  if (method === "PATCH" && path.endsWith("/:threadId")) return shape({ title: string }, ["title"]);
  if (path.endsWith("/fork")) return shape({ id: string, atCheckpointId: string, atMessageId: string, metadata: object });
  if (path.endsWith("/records/:namespace")) return shape({ id: string, scope: object, data: {} }, ["data"]);
  return undefined;
}

function success(path: string, method: string): { status: number; schema?: Schema; streaming?: boolean; events?: boolean } {
  if (GRAPH_STREAM.test(path)) return { status: 200, streaming: true, events: true };
  const evalWrite = evalWrites[`${method} ${path}`];
  if (evalWrite) return { status: evalWrite.creates ? 201 : 200, schema: object };
  if (GRAPH_RUN.test(path)) return { status: 200, schema: ref("GraphOutcome") };
  if (path.endsWith("/generate")) return { status: 200, schema: ref("Outcome") };
  if (path.endsWith("/state/stream") || /\/agents\/:agentId\/stream$/.test(path)) return { status: 200, streaming: true };
  if (method === "PUT" && path.endsWith("/thread")) return { status: 200, schema: object };
  if (method === "DELETE" || method === "PUT" || method === "PATCH" || /\/(dispose|abort|signals|attach|detach)$/.test(path)) return { status: 204 };
  if (method === "POST" && /\/(follow-up|resume|recover)$/.test(path)) return { status: 202, schema: ref("ExecutionReceipt") };
  if (method === "POST") return { status: /\/(sessions|threads|fork|records\/:namespace)$/.test(path) ? 201 : 200, schema: object };
  if (path.endsWith("/state")) return { status: 200, schema: ref("State") };
  if (path === "/api/agents") return { status: 200, schema: array(agent) };
  if (path === "/api/agents/:agentId") return { status: 200, schema: agent };
  if (path.endsWith("/tools")) return { status: 200, schema: array(tool) };
  if (path.endsWith("/plugins")) return { status: 200, schema: array(plugin) };
  if (path === "/api/graphs" || path === EVAL_SCORES + "/summary" || path === EVAL_SCORERS || path.endsWith("/models")) return { status: 200, schema: array(object) };
  if (/\/(sessions|threads|history|checkpoints|streams|turns|model-attempts|tool-executions|interrupts|records\/:namespace|runs|steps|runs\/:runId\/agents|datasets|cases|experiments|results|evals\/scores)$/.test(path)) return { status: 200, schema: ref("Page") };
  return { status: 200, schema: object };
}

/** The router supplies paths/methods so endpoint additions cannot silently disappear from the document. */
export function openapiDocument(routes: readonly { path: string; method: string }[], prefix: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    if (!route.path.startsWith("/api/") && route.path !== "/api") continue;
    const path = prefix + route.path.replace(/:([A-Za-z]+)/g, "{$1}");
    const parameters: Record<string, unknown>[] = [...route.path.matchAll(/:([A-Za-z]+)/g)].map(match => ({ name: match[1], in: "path", required: true, schema: string }));
    if (route.method === "GET") {
      const paged = success(route.path, route.method).schema?.$ref === "#/components/schemas/Page";
      const query = [...(paged ? ["limit", "cursor"] : []),
      ...(/\/api\/agents\/:agentId\/(sessions(?:\/:sessionId(?:\/(?:queue|models?|state(?:\/stream)?|threads(?:\/.+)?))?)?|records\/:namespace(?:\/:recordId)?|streams)$/.test(route.path) ? ["scope"] : []),
      ...(/^\/api\/graphs\/:graphId\/runs/.test(route.path) || (EVALS.test(route.path) && route.path !== EVAL_SCORERS) ? ["scope"] : []),
      ...(route.path === EVAL_DATASETS ? ["agentId"] : []),
      ...(route.path === EVAL_SCORES ? ["agentId", "scorer", "passed", "streamId"] : route.path === EVAL_SCORES + "/summary" ? ["agentId", "since"] : []),
      ...(route.path === EVAL_EXPERIMENT + "/compare" ? ["baselineId"] : []),
      ...(route.path === "/api/graphs/:graphId/runs" ? ["status"] : []),
      ...(route.path.endsWith("/history") ? ["atCheckpointId"] : []),
      ...(/\/(streams|turns|model-attempts|tool-executions|interrupts|results)$/.test(route.path) ? ["status"] : [])];
      for (const name of query) parameters.push({
        name, in: "query", required: name === "baselineId" || (name === "agentId" && route.path.startsWith(EVAL_SCORES)), schema: name === "limit" ? { type: "integer", minimum: 1, maximum: 200 } : string,
        ...(name === "scope" ? { description: "JSON-encoded scope object" } : name === "scorer" ? { description: "Empty for users' feedback" } : {})
      });
    }
    if (route.method === "DELETE" && (route.path === "/api/graphs/:graphId/runs/:runId" || EVALS.test(route.path)))
      parameters.push({ name: "scope", in: "query", required: false, schema: string, description: "JSON-encoded scope object" });
    if (route.method === "DELETE" && route.path.endsWith("/:threadId")) parameters.push({
      name: "permanent", in: "query", required: false, schema: { type: "boolean" },
      description: "true purges a thread that was already soft-deleted; otherwise the thread is soft-deleted",
    });
    const result = success(route.path, route.method);
    const responses: Record<string, unknown> = {
      [result.status]: {
        description: result.events ? "SSE graph events in order, each named by its type; disconnect detaches the viewer without cancelling the run"
          : result.streaming ? "SSE state.changed snapshots; disconnect detaches the viewer without aborting execution" : result.status === 204 ? "No content" : "Success",
        ...(/\/agents\/:agentId\/stream$/.test(route.path) ? { headers: AGENT_STREAM_HEADERS } : route.path.endsWith("/state/stream") ? { headers: STATE_STREAM_HEADERS }
          : GRAPH_STREAM.test(route.path) ? { headers: GRAPH_STREAM_HEADERS } : {}),
        ...(result.streaming ? { content: { "text/event-stream": { schema: string } } } : result.schema ? { content: { "application/json": { schema: result.schema } } } : {})
      }
    };
    const writes = WRITE_METHODS.includes(route.method);
    for (const [status, description] of [[HTTP_STATUS.BAD_REQUEST, "Invalid request"], [HTTP_STATUS.UNAUTHORIZED, "Authentication required"], [HTTP_STATUS.FORBIDDEN, "Request not permitted"], [HTTP_STATUS.NOT_FOUND, "Resource not found"], [HTTP_STATUS.CONFLICT, "State conflict"], [HTTP_STATUS.PAYLOAD_TOO_LARGE, "Request body too large"], ...(writes ? [[HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, "Request body is not JSON"] as const] : []), [HTTP_STATUS.TOO_MANY_REQUESTS, "Pending input capacity exceeded"], [HTTP_STATUS.INTERNAL_SERVER_ERROR, "Unexpected error"], [HTTP_STATUS.BAD_GATEWAY, "Provider error"], [HTTP_STATUS.SERVICE_UNAVAILABLE, "Unavailable runtime or storage"]] as const)
      responses[status] = { description, content: { "application/json": { schema: ref("Error") } } };
    const body = writes ? requestSchema(route.path, route.method) : undefined;
    (paths[path] ??= {})[route.method.toLowerCase()] = {
      operationId: route.method.toLowerCase() + route.path.replace(/[^A-Za-z0-9]+/g, "_"), parameters,
      ...(body ? { requestBody: { required: true, content: { "application/json": { schema: body } } } } : {}), responses,
    };
  }
  return { openapi: "3.1.0", info: { title: "Beavory API", version: "0.1.0" }, paths, components: { schemas } };
}
