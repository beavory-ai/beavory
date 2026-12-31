import { expect, test } from "vitest";
import { EndpointRouter } from "../src/http/endpoint.js";
import { ErrorView } from "../src/http/error-view.js";
import { registerAgents } from "../src/http/routes/agents.js";
import { registerPlugins } from "../src/http/routes/plugins.js";
import { registerSessions } from "../src/http/routes/sessions.js";
import { registerThreads } from "../src/http/routes/threads.js";
import { registerRecords } from "../src/http/routes/records.js";
import { registerState } from "../src/http/routes/state.js";
import { registerGraphs } from "../src/http/routes/graphs.js";
import {
  CASE_CREATE_FIELDS, CASE_UPDATE_FIELDS, DATASET_CREATE_FIELDS, DATASET_UPDATE_FIELDS, EXPERIMENT_CONTINUE_FIELDS, EXPERIMENT_START_FIELDS, FEEDBACK_FIELDS, registerEvals,
} from "../src/http/routes/evals.js";
import { ThreadStateHub } from "../src/runtime/thread-state-hub.js";
import { openapiDocument } from "../src/http/openapi.js";

test("route inventory covers the reviewed public SDK runtime surface", () => {
  const app = new EndpointRouter(), errors = new ErrorView();
  const unused = (): never => { throw Error("Registration must not read runtimes"); };
  registerAgents(app, unused, new ThreadStateHub(), errors); registerSessions(app, unused, unused, errors);
  registerPlugins(app, unused, { list: unused, attach: unused, detach: unused });
  registerThreads(app, unused, unused, errors); registerRecords(app, unused);
  registerState(app, unused, unused, new ThreadStateHub(), errors);
  registerGraphs(app, unused, { track: unused, abortGraphRun: unused }, errors);
  registerEvals(app, unused, errors);
  const a = "/api/agents/:agentId";
  const SESSION_PATH = a + "/sessions/:sessionId";
  const THREAD_PATH = SESSION_PATH + "/threads/:threadId";
  const d = "/api/evals/datasets/:datasetId", x = "/api/evals/experiments/:experimentId";
  const g = "/api/graphs/:graphId", run = g + "/runs/:runId";
  const expected = [
    "GET /api/agents", `GET ${a}`, `GET ${a}/tools`, `GET ${a}/streams`, `GET ${a}/plugins`, `POST ${a}/plugins/:pluginId/attach`, `POST ${a}/plugins/:pluginId/detach`, ...["generate", "stream", "signals", "streams/:streamId/abort", "calls/:callId/abort"].map(path => `POST ${a}/${path}`),
    `GET ${a}/sessions`, `POST ${a}/sessions`, `GET ${SESSION_PATH}`,
    ...["dispose", "follow-up", "resume", "recover", "signals", "abort", "threads"].map(path => `POST ${SESSION_PATH}/${path}`),
    ...["model", "model/effort", "thread"].map(path => `PUT ${SESSION_PATH}/${path}`),
    ...["queue", "model", "models", "threads", "state", "state/stream"].map(path => `GET ${SESSION_PATH}/${path}`),
    `GET ${THREAD_PATH}`, `PATCH ${THREAD_PATH}`, `DELETE ${THREAD_PATH}`, `POST ${THREAD_PATH}/fork`,
    ...["snapshot", "history", "checkpoints", "checkpoints/:checkpointId", "streams", "streams/:streamId", "turns", "model-attempts", "tool-executions", "interrupts", "interrupts/:interruptId"].map(path => `GET ${THREAD_PATH}/${path}`),
    `POST ${a}/records/:namespace`, `GET ${a}/records/:namespace`, `GET ${a}/records/:namespace/:recordId`,
    "GET /api/graphs", `GET ${g}`, `POST ${g}/run`, `POST ${g}/stream`, `GET ${g}/runs`, `GET ${run}`, `GET ${run}/steps`, `GET ${run}/agents`,
    `POST ${g}/calls/:callId/abort`, `POST ${run}/abort`, `DELETE ${run}`,
    "GET /api/evals/datasets", "POST /api/evals/datasets", ...["GET", "PATCH", "DELETE"].flatMap(method => [`${method} ${d}`, `${method} /api/evals/cases/:caseId`]),
    `GET ${d}/cases`, `POST ${d}/cases`, `POST ${d}/cases/from-run`, `GET ${d}/experiments`, `POST ${d}/experiments`,
    `GET ${x}`, `DELETE ${x}`, `GET ${x}/results`, `GET ${x}/compare`, `POST ${x}/answer`, `POST ${x}/continue`, `POST ${x}/cancel`,
    "GET /api/evals/scorers", "GET /api/evals/scores", "GET /api/evals/scores/summary", "DELETE /api/evals/scores/:streamId", "POST /api/evals/feedback",
  ];
  expect(app.routes.map(route => `${route.method} ${route.path}`).sort()).toEqual(expected.sort());
  const document = openapiDocument(app.routes, "/beavory");
  const documented = Object.entries(document.paths).flatMap(([path, methods]) => Object.keys(methods)
    .map(method => `${method.toUpperCase()} ${path.replace(/^\/beavory/, "").replace(/\{([^}]+)\}/g, ":$1")}`));
  expect(documented.sort()).toEqual(expected.sort());
  const signals = document.paths["/beavory/api/agents/{agentId}/signals"]!.post as { responses: Record<string, unknown> };
  expect(signals.responses["204"]).toEqual({ description: "No content" });
  expect(signals.responses["413"]).toMatchObject({ description: "Request body too large" });
  expect(signals.responses["415"]).toMatchObject({ description: "Request body is not JSON" });
  expect(signals.responses["429"]).toMatchObject({ description: "Pending input capacity exceeded" });
  const rename = document.paths["/beavory/api/agents/{agentId}/sessions/{sessionId}/threads/{threadId}"]!.patch as {
    requestBody: { content: { "application/json": { schema: { required: string[] } } } };
  };
  expect(rename.requestBody.content["application/json"].schema.required).toEqual(["title"]);
  const records = document.paths["/beavory/api/agents/{agentId}/records/{namespace}"]!.post as {
    requestBody: { content: { "application/json": { schema: { required: string[] } } } };
  };
  expect(records.requestBody.content["application/json"].schema.required).toContain("data");

  type Operation = { parameters: { name: string }[]; requestBody?: { content: { "application/json": { schema: { required: string[]; properties: object } } } }; responses: Record<string, { description: string; content?: Record<string, unknown> }> };
  const op = (path: string, method: string) => (document.paths["/beavory" + path] as Record<string, Operation>)[method]!;
  const graphPath = "/api/graphs/{graphId}", runPath = graphPath + "/runs/{runId}";
  for (const route of ["/run", "/stream"]) {
    const variants = (op(graphPath + route, "post").requestBody!.content["application/json"].schema as unknown as { oneOf: { required: string[]; properties: Record<string, { properties?: Record<string, { properties?: object; required?: string[] }>; required?: string[] }> }[] }).oneOf;
    expect(variants.map(variant => variant.required)).toEqual([["input"], ["resume"], ["recover"]]);
    expect(Object.keys(variants[0]!.properties)).toEqual(["input", "options", "callId"]);
    expect(Object.keys(variants[0]!.properties.options!.properties!)).toEqual(["runId", "maxSteps", "scope", "context"]);
    expect(Object.keys(variants[1]!.properties.options!.properties!)).toEqual(["maxSteps", "scope", "context"]);
    expect(variants[2]!.properties.recover).toMatchObject({ required: ["runId"], properties: { runId: { type: "string" } } });
    expect(Object.keys(variants[2]!.properties.options!.properties!)).toEqual(["maxSteps", "scope", "context"]);
    expect(variants[1]!.properties.resume!.required).toEqual(["runId", "answers"]);
  }
  expect(op(graphPath + "/run", "post").responses["200"]!.content).toHaveProperty("application/json");
  expect(op(graphPath + "/stream", "post").responses["200"]!.content).toHaveProperty("text/event-stream");
  expect(op(graphPath + "/stream", "post").responses["200"]!.description).not.toContain("state.changed");
  expect(op(runPath + "/abort", "post").requestBody!.content["application/json"].schema.properties).toHaveProperty("scope");
  expect(Object.keys(op(runPath + "/abort", "post").responses)).toContain("204");
  expect(op(graphPath + "/runs", "get").parameters.map(parameter => parameter.name)).toEqual(["graphId", "limit", "cursor", "scope", "status"]);
  expect(op(runPath + "/agents", "get").parameters.map(parameter => parameter.name)).toEqual(["graphId", "runId", "limit", "cursor", "scope"]);
  expect(op(runPath + "/steps", "get").parameters.map(parameter => parameter.name)).toEqual(["graphId", "runId", "limit", "cursor", "scope"]);
  expect(op(runPath, "get").parameters.map(parameter => parameter.name)).toEqual(["graphId", "runId", "scope"]);
  expect(Object.keys(op(runPath, "delete").responses)).toContain("204");
  expect(op(runPath, "delete").parameters.map(parameter => parameter.name)).toEqual(["graphId", "runId", "scope"]);

  type Body = { oneOf?: { required: string[]; properties: Record<string, { properties?: object }> }[]; required?: string[]; properties: Record<string, { properties?: object }> };
  const body = (path: string) => (op(path, "post").requestBody!.content["application/json"].schema as unknown as Body);
  const agentPath = "/api/agents/{agentId}", sessionPath = agentPath + "/sessions/{sessionId}";
  for (const route of ["/generate", "/stream"]) {
    const variants = body(agentPath + route).oneOf!;
    expect(variants.map(variant => variant.required)).toEqual([["input"], ["resume"], ["recover"]]);
    expect(Object.keys(variants[0]!.properties.options!.properties!)).toEqual(["id", "model", "modelOptions", "context", "limits", "disabledTools", "outputJsonSchema", "scope"]);
    expect(Object.keys(variants[1]!.properties.options!.properties!)).toEqual(["model", "modelOptions", "context", "limits", "disabledTools", "outputJsonSchema", "scope"]);
  }
  expect(body(agentPath + "/signals").properties).toHaveProperty("scope");
  expect(Object.keys(body(agentPath + "/streams/{streamId}/abort").properties)).toEqual(["reason", "scope"]);
  expect(Object.keys(body(sessionPath + "/abort").properties)).toEqual(["reason", "streamId"]);
  // A Session takes a model id or a ModelRef, and its reads take ?scope, like core createSession and getSession.
  expect(body(agentPath + "/sessions").properties.model).toEqual({ anyOf: [{ type: "string" }, { $ref: "#/components/schemas/ModelRef" }] });
  for (const suffix of ["", "/queue", "/model", "/models", "/state", "/state/stream"])
    expect(op(sessionPath + suffix, "get").parameters.map(parameter => parameter.name), suffix).toEqual(["agentId", "sessionId", "scope"]);
  const threadPath = sessionPath + "/threads/{threadId}";
  expect(op(sessionPath + "/threads", "get").parameters.map(parameter => parameter.name)).toEqual(["agentId", "sessionId", "limit", "cursor", "scope"]);
  for (const suffix of ["", "/snapshot", "/checkpoints/{checkpointId}", "/streams/{streamId}", "/interrupts/{interruptId}"])
    expect(op(threadPath + suffix, "get").parameters.map(parameter => parameter.name).slice(-1), suffix).toEqual(["scope"]);
  for (const suffix of ["/history", "/checkpoints", "/streams", "/turns", "/model-attempts", "/tool-executions", "/interrupts"])
    expect(op(threadPath + suffix, "get").parameters.map(parameter => parameter.name), suffix).toContain("scope");
  expect(body(sessionPath + "/follow-up").properties).toHaveProperty("options");
  expect(body(sessionPath + "/resume").required).toEqual(["interrupt", "value"]);
  expect(body(sessionPath + "/recover").required).toEqual(["streamId"]);
  expect(Object.keys(body(sessionPath + "/recover").properties.options!.properties!)).toEqual(["model", "modelOptions", "context", "limits", "disabledTools", "outputJsonSchema"]);
  expect(body(sessionPath + "/signals").required).toEqual(["content"]);
  expect(body(sessionPath + "/signals").properties).not.toHaveProperty("threadId");
  expect(Object.keys(op(sessionPath + "/signals", "post").responses)).toContain("204");
  const json = (operation: Operation, status: string) => (operation.responses[status]!.content!["application/json"] as { schema: Record<string, any> }).schema;
  const tool = json(op(agentPath + "/tools", "get"), "200").items;
  expect(Object.keys(tool.properties)).toEqual(["name", "description", "inputJsonSchema", "outputJsonSchema", "progressJsonSchema", "contextJsonSchema", "payloadJsonSchema", "responseJsonSchema"]);
  expect(tool.required).toEqual(["name", "description", "inputJsonSchema", "responseJsonSchema"]);
  expect(json(op(agentPath, "get"), "200").properties).toHaveProperty("contextJsonSchema");
  const model = op(sessionPath + "/model", "put").requestBody!.content["application/json"].schema;
  expect(Object.keys(model.properties)).toEqual(["model", "modelOptions"]);
  expect(model.required).toEqual(["model"]);
  const headers = (operation: Operation) => Object.keys((operation.responses["200"] as { headers?: object }).headers ?? {});
  expect(headers(op(agentPath + "/stream", "post"))).toEqual(["beavory-stream-id", "beavory-thread-id"]);
  expect(headers(op(sessionPath + "/state/stream", "get"))).toEqual(["beavory-thread-id"]);
  expect(headers(op(graphPath + "/stream", "post"))).toEqual(["beavory-run-id"]);
  expect(json(op(graphPath + "/run", "post"), "200")).toEqual({ $ref: "#/components/schemas/GraphOutcome" });
  expect(document.components.schemas.GraphOutcome).toMatchObject({ required: ["graphId", "runId", "status", "reason", "state", "interrupts", "error", "startedAt", "endedAt"] });
  expect(document.components.schemas.GraphOutcome!.properties).not.toHaveProperty("checkpoint");

  // Evals: what each route takes and answers.
  const datasets = "/api/evals/datasets", dataset = datasets + "/{datasetId}", evalCase = "/api/evals/cases/{caseId}", experiment = "/api/evals/experiments/{experimentId}";
  const write = (path: string, method = "post") => {
    const { properties, required } = op(path, method).requestBody!.content["application/json"].schema;
    return [Object.keys(properties), required];
  };
  expect(write(datasets)).toEqual([[...DATASET_CREATE_FIELDS], ["agentId"]]);
  expect(write(dataset, "patch")).toEqual([[...DATASET_UPDATE_FIELDS, "scope"], []]);
  expect(write(dataset + "/cases")).toEqual([[...CASE_CREATE_FIELDS, "scope"], ["input"]]);
  expect(write(dataset + "/cases/from-run")).toEqual([["streamId", "scope"], ["streamId"]]);
  expect(write(evalCase, "patch")).toEqual([[...CASE_UPDATE_FIELDS, "scope"], []]);
  expect(write(dataset + "/experiments")).toEqual([[...EXPERIMENT_START_FIELDS], []]);
  expect(write(experiment + "/answer")).toEqual([["resultId", "answers", ...EXPERIMENT_CONTINUE_FIELDS], ["resultId", "answers"]]);
  expect(write(experiment + "/continue")).toEqual([[...EXPERIMENT_CONTINUE_FIELDS], []]);
  expect(write(experiment + "/cancel")).toEqual([["scope"], []]);
  const read = (path: string, method = "get") => op(path, method).parameters.map(parameter => parameter.name).filter(name => !path.includes(`{${name}}`));
  expect(read(datasets)).toEqual(["limit", "cursor", "scope", "agentId"]);
  for (const path of [dataset + "/cases", dataset + "/experiments"]) expect(read(path), path).toEqual(["limit", "cursor", "scope"]);
  expect(read(experiment + "/results")).toEqual(["limit", "cursor", "scope", "status"]);
  expect(op(experiment + "/compare", "get").parameters).toMatchObject([{ name: "experimentId" }, { name: "scope", required: false }, { name: "baselineId", required: true }]);
  for (const path of [dataset, evalCase, experiment]) for (const method of ["get", "delete"]) expect(read(path, method), method + path).toEqual(["scope"]);
  expect((op(dataset + "/experiments", "post").requestBody!.content["application/json"].schema.properties)).toMatchObject({ repeat: { minimum: 1, maximum: 1000 }, concurrency: { minimum: 1, maximum: 100 } });
  expect(write("/api/evals/feedback")).toEqual([[...FEEDBACK_FIELDS, "scope"], ["streamId", "score"]]);
  const scores = "/api/evals/scores", needed = (path: string) => op(path, "get").parameters.filter(parameter => (parameter as { required?: boolean }).required).map(({ name }) => name);
  expect([read(scores), needed(scores)]).toEqual([["limit", "cursor", "scope", "agentId", "scorer", "passed", "streamId"], ["agentId"]]);
  expect([read(scores + "/summary"), needed(scores + "/summary")]).toEqual([["scope", "agentId", "since"], ["agentId"]]);
  expect(read(scores + "/{streamId}", "delete")).toEqual(["scope"]);
  expect(json(op(scores, "get"), "200")).toEqual({ $ref: "#/components/schemas/Page" });
  expect([read("/api/evals/scorers"), json(op("/api/evals/scorers", "get"), "200")]).toEqual([[], expect.objectContaining({ type: "array" })]);
  expect(json(op(scores + "/summary", "get"), "200")).toMatchObject({ type: "array" });
  expect(json(op("/api/evals/feedback", "post"), "201")).toBeDefined();
  const ok = (path: string, method: string) => Object.keys(op(path, method).responses)[0];
  for (const path of [datasets, dataset + "/cases", dataset + "/cases/from-run", dataset + "/experiments"]) expect(json(op(path, "post"), "201"), path).toBeDefined();
  for (const [path, method] of [[dataset, "patch"], [evalCase, "patch"], ...["answer", "continue", "cancel"].map(name => [`${experiment}/${name}`, "post"])] as const) expect(json(op(path, method), "200"), path).toBeDefined();
  for (const path of [dataset, evalCase, experiment]) expect(ok(path, "delete")).toBe("204");
  expect(json(op(dataset + "/cases", "get"), "200")).toEqual({ $ref: "#/components/schemas/Page" });
});
