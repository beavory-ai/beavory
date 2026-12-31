import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { BeavoryServerError } from "../errors.js";
import { runtimeFor } from "../runtime/context.js";
import type { Beavory } from "../beavory.js";
import { authenticate } from "./access.js";
import { maxHeaderSize } from "node:http";
import { URLPattern } from "node:url";
import type { Endpoint } from "./endpoint.js";
import { endpoints, handleEndpoint } from "./endpoints.js";
import { openapiDocument } from "./openapi.js";
import { describeHttpError, requireJsonContent, routeParam, CONTENT_TYPE_HEADER, HTTP_ERROR_CODE, HTTP_STATUS, MAX_REQUEST_BODY_BYTES, payloadTooLarge } from "./protocol.js";
import { SSE_HEADERS, type SseTransport } from "./sse.js";

export type FastifyApp = FastifyInstance<any, any, any, any, any>;
export const FASTIFY_PRE_CLOSE_HOOK = "preClose";
/** The longest path parameter Beavory routes accept: an ID as long as a request header allows. */
export const MAX_PARAM_LENGTH = maxHeaderSize;

const HEAD_METHOD = "HEAD";
const GET_METHOD = "GET";
const API_WILDCARD = "/api/*";
// Only the pathname is read, so any valid base works.
const PATH_BASE = "http://localhost";
type BeavoryRoute = { Params: Record<string, string>; Querystring: Record<string, string | string[]> };
type BeavoryRequest = FastifyRequest<BeavoryRoute>;
const REQUEST_HOOK = "onRequest";
// Route config key on the wildcard route: matches a request against Beavory's routes.
const WILDCARD_MATCH = "beavoryWildcardMatch";
type WildcardMatch = (request: FastifyRequest) => { endpoint: Endpoint; groups: Record<string, string | undefined> } | null;
const BODYLESS_METHODS = new Set(["GET", HEAD_METHOD]);
const BODY_TOO_LARGE_CODE = "FST_ERR_CTP_BODY_TOO_LARGE";
const INVALID_BODY_CODES = new Set([
  "FST_ERR_CTP_INVALID_JSON_BODY", "FST_ERR_CTP_EMPTY_JSON_BODY", "FST_ERR_CTP_INVALID_CONTENT_LENGTH",
]);

function webRequest(request: FastifyRequest, reply: FastifyReply, prefix: string, body?: Buffer): Request {
  const url = new URL(request.url, `${request.protocol}://${request.host}`);
  url.pathname = url.pathname.slice(prefix.length);
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (!name.startsWith(":") && value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const connection = new AbortController();
  const disconnect = () => { if (!reply.raw.writableFinished) connection.abort(); };
  if (reply.raw.destroyed) disconnect();
  else reply.raw.once("close", disconnect);
  const requestSignal = request.signal;
  const signal = requestSignal ? AbortSignal.any([connection.signal, requestSignal]) : connection.signal;
  return new Request(url, {
    method: request.method, headers, signal,
    body: body?.length && !BODYLESS_METHODS.has(request.method) ? new Uint8Array(body) : undefined
  });
}

/** Whether Beavory's wildcard route caught a path no Beavory route matches: such a request is the app's to answer. */
export function isAppPath(request: FastifyRequest): boolean {
  const match = (request.routeOptions.config as { [WILDCARD_MATCH]?: WildcardMatch })[WILDCARD_MATCH];
  return match !== undefined && match(request) === null;
}

export function registerFastifyApi(
  app: FastifyApp, beavory: Beavory, openapiPath: string, transport: SseTransport,
  bodyLimit = app.initialConfig.bodyLimit ?? MAX_REQUEST_BODY_BYTES,
): void {
  const prefix = app.prefix;
  const runtime = runtimeFor(beavory);
  const routes = endpoints(runtime);
  const { auth } = beavory.server;
  const bodies = new WeakMap<FastifyRequest, { raw?: Buffer; error?: Error }>();
  const parseJson = app.getDefaultJsonParser(app.initialConfig.onProtoPoisoning ?? "error", app.initialConfig.onConstructorPoisoning ?? "error");
  // Checked before Fastify parses the body or Beavory authenticates.
  app.addHook(REQUEST_HOOK, async request => {
    if (!isAppPath(request)) requireJsonContent(request.method, request.headers[CONTENT_TYPE_HEADER]);
  });
  app.removeAllContentTypeParsers();
  // Only JSON media types reach this parser; the request hook answers 415 to the rest.
  app.addContentTypeParser<Buffer>("*", { parseAs: "buffer" }, (request, body, done) => {
    parseJson(request, body.toString(), (error, value) => {
      // Native hooks see parsed JSON. Beavory reports parse errors after authentication.
      if (auth || error) bodies.set(request, { raw: auth ? body : undefined, error: error ?? undefined });
      done(null, value);
    });
  });
  app.setErrorHandler((error, _request, reply) => {
    const native = error as Partial<FastifyError> | undefined;
    if (native?.code === BODY_TOO_LARGE_CODE) error = payloadTooLarge(bodyLimit);
    else if (INVALID_BODY_CODES.has(native?.code ?? "")) error = new BeavoryServerError(HTTP_ERROR_CODE.INVALID_REQUEST, "Expected JSON object");
    const { status, payload } = describeHttpError(error, runtime.errors.exposed);
    const nativeStatus = native?.statusCode;
    reply.code(status === HTTP_STATUS.INTERNAL_SERVER_ERROR && typeof nativeStatus === "number" && Number.isInteger(nativeStatus)
      && nativeStatus >= HTTP_STATUS.BAD_REQUEST && nativeStatus < HTTP_STATUS.INTERNAL_SERVER_ERROR ? nativeStatus : status).send(payload);
  });
  const serve = async (endpoint: Endpoint, param: (name: string) => string | undefined, request: BeavoryRequest, reply: FastifyReply) => {
    const response = await runtime.sessions.request(async () => {
      const body = bodies.get(request);
      bodies.delete(request);
      const scope = auth ? await authenticate(webRequest(request, reply, prefix, body?.raw), auth, endpoint.path, param) : undefined;
      const result = await handleEndpoint(runtime, endpoint, {
        scope, prefix, param, readJson: () => {
          if (body?.error) throw body.error;
          return request.body;
        },
        queries: () => Object.fromEntries(Object.entries(request.query).map(([key, value]) => [key, Array.isArray(value) ? value : [value]])),
      });
      if ("subscribe" in result) return { headers: result.headers, stream: request.method === HEAD_METHOD ? null : transport.open(result.subscribe, () => { reply.raw.destroy(); }) };
      if ("events" in result) return { headers: result.headers, stream: request.method === HEAD_METHOD ? null : transport.openEvents(result.events, () => { reply.raw.destroy(); }) };
      return result;
    });
    if ("stream" in response) return reply.headers({ ...SSE_HEADERS, ...response.headers }).send(response.stream ?? undefined);
    return reply.code(response.status).send(response.payload);
  };
  for (const endpoint of routes) app.route<BeavoryRoute>({
    method: endpoint.method, url: endpoint.path, bodyLimit,
    handler: (request, reply) => serve(endpoint, name => request.params[name], request, reply),
  });
  const document = openapiDocument(routes, prefix);
  app.get(openapiPath, async () => document);
  // Fastify refuses a path parameter longer than the app's `maxParamLength`, which only the app's constructor sets.
  // A wildcard has no such limit, so on an app with a lower limit it takes those paths and matches them like the web adapters do.
  const { maxParamLength, routerOptions } = app.initialConfig as { maxParamLength?: number; routerOptions?: { maxParamLength?: number } };
  if ((routerOptions?.maxParamLength ?? maxParamLength ?? 0) >= MAX_PARAM_LENGTH) return;
  const patterns = routes.map(endpoint => ({ endpoint, pattern: new URLPattern({ pathname: endpoint.path }) }));
  const match: WildcardMatch = request => {
    const pathname = new URL(request.url, PATH_BASE).pathname.slice(prefix.length);
    const method = request.method === HEAD_METHOD ? GET_METHOD : request.method;
    for (const { endpoint, pattern } of patterns) {
      const found = endpoint.method === method ? pattern.exec({ pathname }) : null;
      if (found) return { endpoint, groups: found.pathname.groups };
    }
    return null;
  };
  app.route<BeavoryRoute>({
    method: [...new Set(routes.map(endpoint => endpoint.method))], url: API_WILDCARD, bodyLimit,
    config: { [WILDCARD_MATCH]: match },
    handler(request, reply) {
      const found = match(request);
      if (!found) return reply.callNotFound();
      return serve(found.endpoint, name => routeParam(found.groups[name]), request, reply);
    },
  });
}
