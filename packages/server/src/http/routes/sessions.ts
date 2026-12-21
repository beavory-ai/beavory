import { json, noContent, type EndpointRequest, type EndpointRouter } from "../endpoint.js";
import { sessionDescriptor } from "../descriptors.js";
import type { Session } from "@tessar/core";
import {
  body, query, required, bad, callOptions, continuationTarget, ROUTE_PARAM, HTTP_ERROR_MESSAGE, HTTP_STATUS,
  SCOPED_PAGE_QUERY_FIELDS, SESSION_CALL_OPTION_FIELDS, wireModel,
} from "../protocol.js";
import type { RuntimeRegistry } from "../../runtime/runtime-registry.js";
import type { SessionRegistry } from "../../runtime/session-registry.js";
import { isDotSegment } from "../../runtime/validation.js";
import { SERVER_ERROR_CODE, TessarServerError } from "../../errors.js";
import { AGENT_PATH, SESSIONS_SEGMENT } from "./agents.js";
import { scoped } from "../access.js";

const SESSIONS_PATH = AGENT_PATH + SESSIONS_SEGMENT;
export const SESSION_PATH = SESSIONS_PATH + "/:sessionId";

/** Sessions and records belong to the Controller that owns the Agent in the route. */
export function controllerId(runtimes: RuntimeRegistry, c: EndpointRequest): string {
  const agentId = required(runtimes.agents.get(c.param(ROUTE_PARAM.AGENT_ID)!)).id;
  const id = runtimes.agentControllers.get(agentId);
  if (id === undefined) throw new TessarServerError(SERVER_ERROR_CODE.SESSIONS_NOT_SUPPORTED,
    "Agent " + agentId + " is not registered through a Controller, so it has no sessions or records");
  return id;
}

export function registerSessions(app: EndpointRouter, runtimes: () => RuntimeRegistry, sessions: () => SessionRegistry) {
  const controller = (c: EndpointRequest) => runtimes().controllers.get(controllerId(runtimes(), c))!;
  app.post(SESSIONS_PATH, async c => {
    const options = await body(c, ["id", "scope", "model", "metadata", "threadId"]);
    if (isDotSegment(options.threadId)) bad("threadId must be an addressable URL segment");
    options.scope = scoped(c.scope, options.scope);
    wireModel(options.model);
    return json(sessionDescriptor(await sessions().create(controllerId(runtimes(), c), options)), HTTP_STATUS.CREATED);
  });
  app.get(SESSIONS_PATH, async c => {
    const options = query(c, SCOPED_PAGE_QUERY_FIELDS);
    options.scope = scoped(c.scope, options.scope);
    return json(await controller(c).listSessions(options));
  });
  const get = (c: EndpointRequest) => sessions().get(controllerId(runtimes(), c), c.param(ROUTE_PARAM.SESSION_ID)!, c.scope);
  /** For GET routes that take no query parameters. */
  const read = (c: EndpointRequest) => { query(c, []); return get(c); };
  app.get(SESSION_PATH, async c => json(sessionDescriptor(await read(c))));
  app.post(SESSION_PATH + "/dispose", async c => { await sessions().close(controllerId(runtimes(), c), c.param(ROUTE_PARAM.SESSION_ID)!, c.scope); return noContent(); });
  app.post(SESSION_PATH + "/follow-up", async c => {
    const value = await body(c, ["input", "options"]);
    if (value.input === undefined) bad(HTTP_ERROR_MESSAGE.INPUT_REQUIRED);
    const options = callOptions(value.options, SESSION_CALL_OPTION_FIELDS);
    return json(await (await get(c)).followUp(value.input, options), HTTP_STATUS.ACCEPTED);
  });
  app.post(SESSION_PATH + "/resume", async c => {
    const value = await body(c, ["interrupt", "value", "options"]);
    const { id } = continuationTarget(value.interrupt, "interrupt", ["id"]);
    if (!Object.hasOwn(value, "value")) bad(HTTP_ERROR_MESSAGE.CONTINUATION_REQUIRED);
    const options = callOptions(value.options, SESSION_CALL_OPTION_FIELDS);
    return json(await (await get(c)).resume({ ...options, interrupt: { id }, value: value.value }), HTTP_STATUS.ACCEPTED);
  });
  app.post(SESSION_PATH + "/recover", async c => {
    const value = await body(c, ["streamId", "options"]);
    if (value.streamId === undefined) bad(HTTP_ERROR_MESSAGE.CONTINUATION_REQUIRED);
    const options = callOptions(value.options, SESSION_CALL_OPTION_FIELDS);
    return json(await (await get(c)).recover({ ...options, streamId: value.streamId }), HTTP_STATUS.ACCEPTED);
  });
  app.post(SESSION_PATH + "/signals", async c => {
    const value = await body(c, ["content", "persist", "tagName", "attributes", "metadata"]);
    if (value.content === undefined) bad(HTTP_ERROR_MESSAGE.CONTENT_REQUIRED);
    await (await get(c)).sendSignal(value as Parameters<Session["sendSignal"]>[0]); return noContent();
  });
  app.post(SESSION_PATH + "/abort", async c => {
    const { reason } = await body(c, ["reason"]);
    if (reason !== undefined && typeof reason !== "string") bad(HTTP_ERROR_MESSAGE.REASON_MUST_BE_STRING);
    await (await get(c)).abort({ reason }); return noContent();
  });
  app.get(SESSION_PATH + "/queue", async c => {
    const session = await read(c);
    return json({ count: session.queue.count(), isEmpty: session.queue.isEmpty() });
  });
  app.get(SESSION_PATH + "/model", async c => json((await read(c)).model.info()));
  app.get(SESSION_PATH + "/models", async c => json((await read(c)).model.list()));
  app.put(SESSION_PATH + "/model", async c => {
    const value = await body(c, ["model", "modelOptions"]);
    if (value.model === undefined) bad("model is required");
    wireModel(value.model, true);
    await (await get(c)).model.switch(value.model, value.modelOptions); return noContent();
  });
  app.put(SESSION_PATH + "/model/effort", async c => {
    const { level } = await body(c, ["level"]);
    if (typeof level !== "string") bad("level is required");
    await (await get(c)).model.setEffort(level); return noContent();
  });
}
