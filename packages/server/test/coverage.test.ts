import { expect, test } from "vitest";
import { EndpointRouter } from "../src/http/endpoint.js";
import { registerAgents } from "../src/http/routes/agents.js";
import { registerSessions } from "../src/http/routes/sessions.js";
import { registerThreads } from "../src/http/routes/threads.js";
import { registerRecords } from "../src/http/routes/records.js";
import { registerState } from "../src/http/routes/state.js";
import { registerGraphs } from "../src/http/routes/graphs.js";
import { ThreadStateHub } from "../src/runtime/thread-state-hub.js";
import { openapiDocument } from "../src/http/openapi.js";

test("route inventory covers the reviewed public SDK runtime surface", () => {
  const app = new EndpointRouter();
  const unused = (): never => { throw Error("Registration must not read runtimes"); };
  registerAgents(app, unused, new ThreadStateHub()); registerSessions(app, unused, unused);
  registerThreads(app, unused, unused); registerRecords(app, unused);
  registerState(app, unused, unused, new ThreadStateHub());
  registerGraphs(app, unused, { track: unused, abortGraphRun: unused });
  const a = "/api/agents/:agentId";
  const SESSION_PATH = a + "/sessions/:sessionId";
  const THREAD_PATH = SESSION_PATH + "/threads/:threadId";
  const g = "/api/graphs/:graphId", run = g + "/runs/:runId";
  const expected = [
    "GET /api/agents", `GET ${a}`, `GET ${a}/tools`, `GET ${a}/streams`, ...["generate", "stream", "signals", "streams/:streamId/abort", "calls/:callId/abort"].map(path => `POST ${a}/${path}`),
    `GET ${a}/sessions`, `POST ${a}/sessions`, `GET ${SESSION_PATH}`,
    ...["dispose", "follow-up", "resume", "recover", "signals", "abort", "threads"].map(path => `POST ${SESSION_PATH}/${path}`),
    ...["model", "model/effort", "thread"].map(path => `PUT ${SESSION_PATH}/${path}`),
    ...["queue", "model", "models", "threads", "state", "state/stream"].map(path => `GET ${SESSION_PATH}/${path}`),
    `GET ${THREAD_PATH}`, `PATCH ${THREAD_PATH}`, `DELETE ${THREAD_PATH}`, `POST ${THREAD_PATH}/fork`,
    ...["snapshot", "history", "checkpoints", "checkpoints/:checkpointId", "streams", "streams/:streamId", "turns", "model-attempts", "tool-executions", "interrupts", "interrupts/:interruptId"].map(path => `GET ${THREAD_PATH}/${path}`),
    `POST ${a}/records/:namespace`, `GET ${a}/records/:namespace`, `GET ${a}/records/:namespace/:recordId`,
    "GET /api/graphs", `GET ${g}`, `POST ${g}/run`, `POST ${g}/stream`, `GET ${g}/runs`, `GET ${run}`, `GET ${run}/steps`, `GET ${run}/agents`,
    `POST ${g}/calls/:callId/abort`, `POST ${run}/abort`, `DELETE ${run}`,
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
    expect(Object.keys(variants[0]!.properties.options!.properties!)).toEqual(["id", "model", "modelOptions", "context", "limits", "outputJsonSchema", "scope"]);
    expect(Object.keys(variants[1]!.properties.options!.properties!)).toEqual(["model", "modelOptions", "context", "limits", "outputJsonSchema", "scope"]);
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
  expect(Object.keys(body(sessionPath + "/recover").properties.options!.properties!)).toEqual(["model", "modelOptions", "context", "limits", "outputJsonSchema"]);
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
});
