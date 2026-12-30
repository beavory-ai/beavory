import { BeavoryError, errorInfo, MessageCodec, normalizeContent, normalizeScope, type AgentCallOptions, type ErrorInfo, type RuntimeState, type SessionCallOptions } from "@beavory/core";
import type { EndpointRequest } from "./endpoint.js";
import { BeavoryServerError, SERVER_ERROR_CODE } from "../errors.js";
import { isDotSegment } from "../runtime/validation.js";
import { outputSchemaFromJson } from "./output-schema.js";
import { echo } from "./echo.js";

export const HTTP_STATUS = {
  OK: 200,
  CREATED: 201,
  ACCEPTED: 202,
  NO_CONTENT: 204,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_SERVER_ERROR: 500,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
} as const;

export const HTTP_ERROR_CODE = {
  INVALID_REQUEST: "InvalidRequest",
  NOT_FOUND: "NotFound",
  COMMIT_CONFLICT: "CommitConflict",
  INPUT_QUEUE_FULL: "InputQueueFull",
  SESSION_BUSY: "SessionBusy",
  PAYLOAD_TOO_LARGE: "PayloadTooLarge",
  UNSUPPORTED_MEDIA_TYPE: "UnsupportedMediaType",
} as const;

export const HTTP_ERROR_MESSAGE = {
  NOT_FOUND: "Resource not found",
  REQUEST_FAILED: "Runtime request failed",
  INPUT_REQUIRED: "input is required",
  CONTINUATION_REQUIRED: "Missing continuation fields",
  ONE_EXECUTION_INPUT: "Provide exactly one of input, resume or recover",
  ONE_GRAPH_INPUT: "Provide exactly one of input, resume or recover",
  CONTENT_REQUIRED: "content is required",
  REASON_MUST_BE_STRING: "reason must be a string",
} as const;

export function payloadTooLarge(limit: number): BeavoryServerError {
  return new BeavoryServerError(HTTP_ERROR_CODE.PAYLOAD_TOO_LARGE, `Request body exceeds ${limit} bytes`);
}

export const ROUTE_PARAM = {
  AGENT_ID: "agentId",
  SESSION_ID: "sessionId",
  THREAD_ID: "threadId",
  STREAM_ID: "streamId",
  CHECKPOINT_ID: "checkpointId",
  INTERRUPT_ID: "interruptId",
  NAMESPACE: "namespace",
  RECORD_ID: "recordId",
  GRAPH_ID: "graphId",
  RUN_ID: "runId",
  CALL_ID: "callId",
  DATASET_ID: "datasetId",
  CASE_ID: "caseId",
  EXPERIMENT_ID: "experimentId",
} as const;

/** `@beavory/graph` error codes the server maps to HTTP statuses; owned here so the server needs no graph import. */
export const GRAPH_ERROR_CODE = {
  RUN_NOT_FOUND: "GraphRunNotFound",
  RUN_CONFLICT: "GraphRunConflict",
  INVALID: "GraphInvalid",
} as const;

/** `@beavory/evals` error codes, as above. */
export const EVAL_ERROR_CODE = {
  DATASET_NOT_FOUND: "EvalDatasetNotFound",
  CASE_NOT_FOUND: "EvalCaseNotFound",
  EXPERIMENT_NOT_FOUND: "EvalExperimentNotFound",
  RESULT_NOT_FOUND: "EvalResultNotFound",
  CONFLICT: "EvalConflict",
  CHANGED: "EvalChanged",
} as const;

export const PAGE_QUERY_FIELDS = ["limit", "cursor"] as const;
export const SCOPED_PAGE_QUERY_FIELDS = ["scope", ...PAGE_QUERY_FIELDS] as const;
const STRING_FIELDS = ["id", "threadId", "interruptId", "streamId", "level", "atCheckpointId", "atMessageId", "reason", "title", "tagName", "callId"];
const EMPTY_STRING_FIELDS = ["reason", "title"];
const OBJECT_FIELDS = ["metadata", "scope", "options", "modelOptions", "context", "limits", "attributes"];
export const MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
/** Deeper JSON would overflow the stack of what reads it. */
const MAX_JSON_DEPTH = 200;
const CONTENT_LENGTH_HEADER = "content-length";
export const CONTENT_TYPE_HEADER = "content-type";
/** Stream responses name their ids before the first event. */
export const ID_HEADER = { STREAM_ID: "beavory-stream-id", THREAD_ID: "beavory-thread-id", RUN_ID: "beavory-run-id" } as const;
/** Percent-encoded, so an id outside ISO-8859-1 still fits in a header; absent ids are left out. */
export function idHeaders(ids: { streamId?: string | null; threadId?: string | null; runId?: string }): Record<string, string> {
  const headers: Record<string, string> = {};
  if (ids.streamId) headers[ID_HEADER.STREAM_ID] = encodeURIComponent(ids.streamId);
  if (ids.threadId) headers[ID_HEADER.THREAD_ID] = encodeURIComponent(ids.threadId);
  if (ids.runId) headers[ID_HEADER.RUN_ID] = encodeURIComponent(ids.runId);
  return headers;
}
/** The only request body media type Beavory routes accept, besides `application/*+json`. */
export const JSON_MEDIA_TYPE = "application/json";
const JSON_MEDIA_TYPE_PREFIX = "application/";
const JSON_MEDIA_TYPE_SUFFIX = "+json";
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);
const ERROR_STATUS_BY_CODE = new Map<string, number>([
  [SERVER_ERROR_CODE.UNAUTHORIZED, HTTP_STATUS.UNAUTHORIZED],
  [SERVER_ERROR_CODE.FORBIDDEN, HTTP_STATUS.FORBIDDEN],
  [HTTP_ERROR_CODE.INPUT_QUEUE_FULL, HTTP_STATUS.TOO_MANY_REQUESTS],
  [HTTP_ERROR_CODE.PAYLOAD_TOO_LARGE, HTTP_STATUS.PAYLOAD_TOO_LARGE],
  [HTTP_ERROR_CODE.UNSUPPORTED_MEDIA_TYPE, HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE],
  ...[
    HTTP_ERROR_CODE.INVALID_REQUEST, "InvalidConfiguration", "InvalidCursor", "InvalidData", "InvalidEvent",
    "InvalidMessage", "InvalidUsage", "SchemaIncompatible", "UnknownTool",
    "UnsupportedBoundary", "UnsupportedModelSelection", "UnsupportedOption",
    GRAPH_ERROR_CODE.INVALID,
  ].map(code => [code, HTTP_STATUS.BAD_REQUEST] as const),
  ...[
    HTTP_ERROR_CODE.NOT_FOUND, SERVER_ERROR_CODE.AGENT_NOT_FOUND, SERVER_ERROR_CODE.CONTROLLER_NOT_FOUND,
    SERVER_ERROR_CODE.GRAPH_NOT_FOUND, SERVER_ERROR_CODE.SESSIONS_NOT_SUPPORTED,
    "CheckpointNotFound", "InterruptNotFound", SERVER_ERROR_CODE.STREAM_NOT_FOUND, "ThreadNotFound", GRAPH_ERROR_CODE.RUN_NOT_FOUND,
    EVAL_ERROR_CODE.DATASET_NOT_FOUND, EVAL_ERROR_CODE.CASE_NOT_FOUND, EVAL_ERROR_CODE.EXPERIMENT_NOT_FOUND, EVAL_ERROR_CODE.RESULT_NOT_FOUND,
  ].map(code => [code, HTTP_STATUS.NOT_FOUND] as const),
  ...[
    HTTP_ERROR_CODE.COMMIT_CONFLICT, "AgentAlreadyBound", "AlreadyResumed", "AlreadyTerminal", SERVER_ERROR_CODE.CANCELLED,
    "ConsumerAlreadyAttached", "InvalidTransition", "ModelContextIncompatible", "OperationDenied", "OwnerActive",
    "OwnershipLost", "PluginStateIncompatible", "RecoveryRequired", "RegistrationConflict", "ResumeIncompatible",
    "SessionAgentMismatch", HTTP_ERROR_CODE.SESSION_BUSY, "StreamLimit", "ThreadBusy", "ThreadNotDeleted", "ThreadNotSelected",
    "ThreadReferenced", "ThreadScopeMismatch", "UnsafeForkPoint", GRAPH_ERROR_CODE.RUN_CONFLICT, EVAL_ERROR_CODE.CONFLICT, EVAL_ERROR_CODE.CHANGED,
    "EffectKeyConflict", "RecoveryUnsupported",
  ].map(code => [code, HTTP_STATUS.CONFLICT] as const),
  // A provider adapter yielded parts out of order or with broken identity: an upstream fault, like provider errors.
  ["InvalidModelStream", HTTP_STATUS.BAD_GATEWAY],
  // Developer errors (a hook or tool returned an invalid result, or an engine invariant broke): the caller cannot fix them.
  ...["AdmissionFailed", "InvalidHookResult", "InvalidToolResult"].map(code => [code, HTTP_STATUS.INTERNAL_SERVER_ERROR] as const),
  ...[
    "ControllerNotReady", SERVER_ERROR_CODE.DISPOSED, "MissingModel", "MissingProvider", "StorageUnavailable",
  ].map(code => [code, HTTP_STATUS.SERVICE_UNAVAILABLE] as const),
]);

export function bad(message: string): never { throw new BeavoryServerError(HTTP_ERROR_CODE.INVALID_REQUEST, message); }
/** Decodes a path parameter taken from a raw URL. */
export function routeParam(value: string | undefined): string | undefined {
  if (value === undefined) return;
  try { return decodeURIComponent(value); } catch { return bad("Invalid route parameter"); }
}
export function required<T>(value: T | null | undefined): T {
  if (value == null) throw new BeavoryServerError(HTTP_ERROR_CODE.NOT_FOUND, HTTP_ERROR_MESSAGE.NOT_FOUND);
  return value;
}
/**
 * Write routes accept only JSON, even when they ignore the body: a cross-site form or simple `fetch` can send
 * `text/plain`, form or bodyless POSTs without a CORS preflight, so checking the type first stops those before auth.
 */
export function requireJsonContent(method: string, contentType: string | null | undefined): void {
  if (!BODY_METHODS.has(method)) return;
  const type = contentType?.split(";")[0]!.trim().toLowerCase() ?? "";
  if (type === JSON_MEDIA_TYPE || (type.startsWith(JSON_MEDIA_TYPE_PREFIX) && type.endsWith(JSON_MEDIA_TYPE_SUFFIX))) return;
  throw new BeavoryServerError(HTTP_ERROR_CODE.UNSUPPORTED_MEDIA_TYPE, `Expected ${JSON_MEDIA_TYPE} request body`);
}
export function limitBody(request: Request): Request {
  const overflow = () => payloadTooLarge(MAX_REQUEST_BODY_BYTES);
  if (Number(request.headers.get(CONTENT_LENGTH_HEADER)) > MAX_REQUEST_BODY_BYTES) {
    if (request.body && !request.body.locked) void request.body.cancel().catch(() => { });
    throw overflow();
  }
  if (request.body && !request.bodyUsed) {
    let bytes = 0;
    const limited = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > MAX_REQUEST_BODY_BYTES) throw overflow();
        controller.enqueue(chunk);
      },
    }));
    return new Request(request, { body: limited, duplex: "half" } as RequestInit);
  }
  return request;
}

/** Goes level by level, so its own stack stays flat. */
function deeperThan(value: object, depth: number): boolean {
  let level = [value];
  for (let reached = 0; level.length; reached++) {
    if (reached === depth) return true;
    level = level.flatMap(item => Object.values(item).filter(child => child !== null && typeof child === "object"));
  }
  return false;
}
/** `validate: false` skips the Agent field rules, for bodies whose `input` is not Agent input (graph state). */
export async function body(request: Pick<EndpointRequest, "readJson">, allowed: readonly string[], validate = true): Promise<Record<string, any>> {
  let value: unknown;
  try { value = await request.readJson(); }
  catch (error) {
    if (BeavoryServerError.isInstance(error) && error.code === HTTP_ERROR_CODE.PAYLOAD_TOO_LARGE) throw error;
    return bad("Expected JSON object");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) bad("Expected JSON object");
  if (deeperThan(value, MAX_JSON_DEPTH)) bad(`JSON is nested more than ${MAX_JSON_DEPTH} levels deep`);
  const unexpected = unexpectedKey(value, allowed);
  if (unexpected !== undefined) bad("Unexpected request field " + echo(unexpected));
  const data = value as Record<string, any>;
  if (validate) validateFields(data);
  return data;
}
export function validateFields(data: Record<string, unknown>): void {
  for (const [key, field] of Object.entries(data)) {
    if (STRING_FIELDS.includes(key) &&
      (typeof field !== "string" || (!EMPTY_STRING_FIELDS.includes(key) && !field.trim()))) bad(key + " must be a string");
    // A lone surrogate cannot be percent-encoded into the stream id headers; refuse it before anything starts.
    if (STRING_FIELDS.includes(key) && !(field as string).isWellFormed()) bad(key + " must be well-formed Unicode");
    if ((key === "id" || key === "callId") && isDotSegment(field)) bad(key + " must be an addressable URL segment");
    if (OBJECT_FIELDS.includes(key) &&
      (!field || typeof field !== "object" || Array.isArray(field))) bad(key + " must be an object");
    if (key === "scope") normalizeScope(field as Parameters<typeof normalizeScope>[0]);
    if (key === "persist" && typeof field !== "boolean") bad("persist must be boolean");
    if (key === "input") validateInput(field);
    if (key === "messages") {
      if (!Array.isArray(field)) bad("messages must be an array");
      for (const message of field) MessageCodec.decode(message);
    }
    if (key === "content") normalizeContent(field as Parameters<typeof normalizeContent>[0]);
  }
}
/** A core call's options as JSON: the request's signal is the server's, and `outputSchema` travels as `outputJsonSchema`. */
type WireCallOptionKey<T> = Exclude<keyof T, "signal" | "outputSchema"> | "outputJsonSchema";
/**
 * AgentCallOptions as JSON; Sessions own `id` and `scope`, so their calls take the smaller list. `parity.types.test.ts`
 * checks each list is complete.
 */
export const SESSION_CALL_OPTION_FIELDS = ["model", "modelOptions", "context", "limits", "outputJsonSchema"] as const satisfies readonly WireCallOptionKey<SessionCallOptions>[];
export const AGENT_CALL_OPTION_FIELDS = [...SESSION_CALL_OPTION_FIELDS, "scope", "id"] as const satisfies readonly WireCallOptionKey<AgentCallOptions>[];
export function callOptions(options: unknown, allowed: readonly string[]): Record<string, any> {
  if (options === undefined) return {};
  if (!options || typeof options !== "object" || Array.isArray(options)) bad("options must be an object");
  const unexpected = unexpectedKey(options, allowed);
  if (unexpected !== undefined) bad("Unexpected options field " + echo(unexpected));
  wireModel((options as Record<string, unknown>).model, true);
  validateFields(options as Record<string, unknown>);
  const { outputJsonSchema, ...call } = options as Record<string, any>;
  if (outputJsonSchema === undefined) return call;
  try { return { ...call, outputSchema: outputSchemaFromJson(outputJsonSchema) }; }
  catch (error) { return bad("options.outputJsonSchema " + (error as Error).message); }
}
function unexpectedKey(value: object, allowed: readonly string[]): string | undefined {
  return Object.keys(value).find(key => !allowed.includes(key));
}
/** The body field `name` must have exactly these fields; their types are checked by `validateFields`. */
export function continuationTarget(value: unknown, name: string, fields: readonly string[]): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== fields.length ||
    fields.some(field => !Object.hasOwn(value, field))) bad(`${name} must be exactly { ${fields.join(", ")} }`);
  validateFields(value as Record<string, unknown>);
  return value as Record<string, any>;
}
export function validateInput(value: unknown): void {
  if (typeof value === "string") return;
  if (!value || typeof value !== "object") bad("input must be text or MessageData");
  for (const message of Array.isArray(value) ? value : [value]) MessageCodec.decode(message);
}
export function query(request: EndpointRequest, allowed: readonly string[]): Record<string, any> {
  const result: Record<string, any> = {};
  for (const [key, values] of Object.entries(request.queries())) {
    if (!allowed.includes(key) || values.length !== 1) bad("Unexpected query parameter");
    const value = values[0]!;
    if (key === "limit") {
      if (!/^[1-9]\d*$/.test(value) || Number(value) > 200) bad("Invalid limit");
      result[key] = Number(value);
    } else if (key === "scope") {
      try { result[key] = normalizeScope(JSON.parse(value)); } catch { bad("Invalid scope JSON"); }
    } else result[key] = value;
  }
  return result;
}
export function describeHttpError(error: unknown) {
  const info = errorInfo(error);
  let status: number = HTTP_STATUS.INTERNAL_SERVER_ERROR;
  if (info.source === "provider") status = HTTP_STATUS.BAD_GATEWAY;
  else if (info.source === "storage") status = HTTP_STATUS.SERVICE_UNAVAILABLE;
  else if (info.source === "beavory" && BeavoryError.isInstance(error)) {
    status = ERROR_STATUS_BY_CODE.get(info.code) ?? HTTP_STATUS.INTERNAL_SERVER_ERROR;
  }
  if (status >= HTTP_STATUS.INTERNAL_SERVER_ERROR) console.error(error);
  return { status, payload: { error: safeError(info, status < HTTP_STATUS.INTERNAL_SERVER_ERROR) } };
}
export function safeError(info: ErrorInfo | null, exposeMessage = false): ErrorInfo | null {
  if (!info) return null;
  const details = info.details && Object.fromEntries(Object.entries(info.details).filter(([key, value]) =>
    ["status", "requestID", "request_id", "type", "param"].includes(key) &&
    ["string", "number", "boolean"].includes(typeof value)));
  return {
    source: info.source, name: info.name, code: info.code, message: exposeMessage ? info.message : HTTP_ERROR_MESSAGE.REQUEST_FAILED, retryable: info.retryable,
    providerId: info.providerId, modelId: info.modelId, pluginId: info.pluginId, eventId: info.eventId,
    toolName: info.toolName, backendId: info.backendId, details: details && Object.keys(details).length ? details : undefined
  };
}
/** A state or an outcome with its error and its tools' errors made safe to send. */
export function safeResult<T extends Pick<RuntimeState, "error" | "tools">>(result: T): T {
  return { ...result, error: safeError(result.error), tools: result.tools.map(tool => ({ ...tool, error: safeError(tool.error) })) };
}

export function wireModel(model: unknown, allowId = false) {
  if (model === undefined || (allowId && typeof model === "string" && model.trim())) return;
  if (!model || typeof model !== "object" || Array.isArray(model) ||
    Object.keys(model).some(key => !["providerId", "modelId", "connectionId"].includes(key)) ||
    !("providerId" in model) || !("modelId" in model) ||
    Object.values(model).some(value => typeof value !== "string")) bad("Expected a model ID or JSON ModelRef");
}
