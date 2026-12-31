import { json, noContent, type EndpointRequest, type EndpointRouter } from "../endpoint.js";
import { sessionDescriptor } from "../descriptors.js";
import {
  assertStorableJson, errorFromInfo, session as sessionHooks, stream as streamHooks,
  type ExecutionReceipt, type PayloadOf, type Session, type SessionOptions,
} from "@beavory/core";
import {
  body, query, required, bad, callOptions, continuationTarget, ROUTE_PARAM, HTTP_ERROR_MESSAGE, HTTP_STATUS,
  SCOPED_PAGE_QUERY_FIELDS, SESSION_CALL_OPTION_FIELDS, wireModel,
} from "../protocol.js";
import type { ErrorView } from "../error-view.js";
import type { RuntimeRegistry } from "../../runtime/runtime-registry.js";
import type { SessionRegistry } from "../../runtime/session-registry.js";
import { isDotSegment } from "../../runtime/validation.js";
import { SERVER_ERROR_CODE, BeavoryServerError } from "../../errors.js";
import { AGENT_PATH, SESSIONS_SEGMENT } from "./agents.js";
import { readScope, scoped } from "../access.js";

const SESSIONS_PATH = AGENT_PATH + SESSIONS_SEGMENT;
export const SESSION_PATH = SESSIONS_PATH + "/:sessionId";
/** Core's `SessionOptions` and `session.sendSignal()` options; `parity.types.test.ts` checks each list is complete. */
export const SESSION_CREATE_FIELDS = ["id", "scope", "model", "metadata", "threadId"] as const satisfies readonly (keyof SessionOptions)[];
export const SESSION_SIGNAL_FIELDS = ["content", "persist", "tagName", "attributes", "metadata"] as const satisfies readonly (keyof Parameters<Session["sendSignal"]>[0])[];

/** Sessions, records and plugins belong to the Controller that owns the Agent in the route. */
export function controllerId(runtimes: RuntimeRegistry, c: EndpointRequest): string {
  const agentId = required(runtimes.agents.get(c.param(ROUTE_PARAM.AGENT_ID)!)).id;
  const id = runtimes.agentControllers.get(agentId);
  if (id === undefined) throw new BeavoryServerError(SERVER_ERROR_CODE.SESSIONS_NOT_SUPPORTED,
    "Agent " + agentId + " is not registered through a Controller, so it has no sessions, records or plugins");
  return id;
}

/** The status storage still shows when an execution's end could not be stored. */
const RUNNING_STATUS = "running";
const INTERRUPTED_STATUS = "interrupted";
/** The events after which a Session call's own signal no longer reaches its execution, sent once its outcome is stored. */
const CALL_ENDS: ReadonlySet<string> = new Set([streamHooks.end, streamHooks.suspended, streamHooks.error]);

/**
 * Each HTTP Session call's own signal, by the stream id of its receipt, so the abort route can cancel only that execution, as
 * a call's `signal` does in core: a queued input is discarded and a running one cancelled, while the queue stays.
 */
interface SessionCall { control: AbortController; ended: PromiseWithResolvers<void> }
interface SessionCalls {
  open: Map<string, SessionCall>;
  /** For each call still waiting for its receipt, the stream ids that ended meanwhile: its own may be one of them. */
  starting: Set<Set<string>>;
  off: () => void;
}
function sessionCalls() {
  const calls = new WeakMap<Session, SessionCalls>();
  /** The Session's calls, observed from before a call starts, so no call can end unseen. */
  const watch = (session: Session): SessionCalls => {
    const existing = calls.get(session);
    if (existing) return existing;
    const watched: SessionCalls = { open: new Map(), starting: new Set(), off: () => { } };
    watched.off = session.subscribe(event => {
      const ended = CALL_ENDS.has(event.type) ? event.streamId
        : event.type === sessionHooks.input.discarded ? (event.payload as { receipt: ExecutionReceipt }).receipt.streamId : undefined;
      if (ended == null) return;
      for (const seen of watched.starting) seen.add(ended);
      const call = watched.open.get(ended);
      if (!call) return;
      watched.open.delete(ended);
      const { error, persistedStatus, status } = event.payload as Partial<PayloadOf<typeof streamHooks.error> & PayloadOf<typeof streamHooks.end>>;
      // Its cancel could not be stored: the abort answers that error, as `session.abort()` rejects with it.
      if (error && (persistedStatus === RUNNING_STATUS || status === INTERRUPTED_STATUS)) call.ended.reject(errorFromInfo(error));
      else call.ended.resolve();
      release(session, watched);
    });
    calls.set(session, watched);
    return watched;
  };
  const release = (session: Session, watched: SessionCalls): void => {
    if (watched.open.size || watched.starting.size) return;
    watched.off();
    if (calls.get(session) === watched) calls.delete(session);
  };
  return {
    async start(session: Session, call: (signal: AbortSignal) => Promise<ExecutionReceipt>): Promise<ExecutionReceipt> {
      const control = new AbortController();
      const watched = watch(session);
      const seen = new Set<string>();
      watched.starting.add(seen);
      try {
        const receipt = await call(control.signal);
        // A call whose execution already ended is not kept: its signal no longer reaches anything.
        if (!seen.has(receipt.streamId)) {
          const ended = Promise.withResolvers<void>();
          // Often nobody aborts the call.
          ended.promise.catch(() => { });
          watched.open.set(receipt.streamId, { control, ended });
        }
        return receipt;
      } finally {
        watched.starting.delete(seen);
        release(session, watched);
      }
    },
    /** Resolves once the call's input is discarded or its execution's outcome is stored, like `session.abort()`. */
    async abort(session: Session, streamId: string, reason: string | undefined): Promise<void> {
      const call = calls.get(session)?.open.get(streamId);
      if (!call) throw new BeavoryServerError(SERVER_ERROR_CODE.STREAM_NOT_FOUND, "No running or queued Session call has stream " + streamId);
      call.control.abort(reason);
      await call.ended.promise;
    },
  };
}

export function registerSessions(app: EndpointRouter, runtimes: () => RuntimeRegistry, sessions: () => SessionRegistry, errors: ErrorView) {
  const calls = sessionCalls();
  const controller = (c: EndpointRequest) => runtimes().controllers.get(controllerId(runtimes(), c))!;
  app.post(SESSIONS_PATH, async c => {
    const options = await body(c, SESSION_CREATE_FIELDS);
    if (isDotSegment(options.threadId)) bad("threadId must be an addressable URL segment");
    options.scope = scoped(c.scope, options.scope);
    wireModel(options.model, true);
    return json(sessionDescriptor(await sessions().create(controllerId(runtimes(), c), options)), HTTP_STATUS.CREATED);
  });
  app.get(SESSIONS_PATH, async c => {
    const options = query(c, SCOPED_PAGE_QUERY_FIELDS);
    options.scope = scoped(c.scope, options.scope);
    return json(await controller(c).listSessions(options));
  });
  app.get(AGENT_PATH + "/streams", async c => {
    const options = query(c, [...SCOPED_PAGE_QUERY_FIELDS, "status"]);
    const page = await controller(c).listStreams({ ...options, scope: scoped(c.scope, options.scope) });
    return json({ ...page, items: page.items.map(record => errors.record(record)) });
  });
  const get = (c: EndpointRequest) => sessions().get(controllerId(runtimes(), c), c.param(ROUTE_PARAM.SESSION_ID)!, c.scope);
  /** For GET routes of the Session itself: `?scope` filters it like `listSessions`. */
  const read = (c: EndpointRequest) => {
    const scope = readScope(c);
    return sessions().get(controllerId(runtimes(), c), c.param(ROUTE_PARAM.SESSION_ID)!, scope);
  };
  app.get(SESSION_PATH, async c => json(sessionDescriptor(await read(c))));
  app.post(SESSION_PATH + "/dispose", async c => { await sessions().close(controllerId(runtimes(), c), c.param(ROUTE_PARAM.SESSION_ID)!, c.scope); return noContent(); });
  app.post(SESSION_PATH + "/follow-up", async c => {
    const value = await body(c, ["input", "options"]);
    if (value.input === undefined) bad(HTTP_ERROR_MESSAGE.INPUT_REQUIRED);
    const options = callOptions(value.options, SESSION_CALL_OPTION_FIELDS);
    const session = await get(c);
    return json(await calls.start(session, signal => session.followUp(value.input, { ...options, signal })), HTTP_STATUS.ACCEPTED);
  });
  app.post(SESSION_PATH + "/resume", async c => {
    const value = await body(c, ["interrupt", "value", "options"]);
    const { id } = continuationTarget(value.interrupt, "interrupt", ["id"]);
    if (!Object.hasOwn(value, "value")) bad(HTTP_ERROR_MESSAGE.CONTINUATION_REQUIRED);
    const options = callOptions(value.options, SESSION_CALL_OPTION_FIELDS);
    const session = await get(c);
    return json(await calls.start(session, signal => session.resume({ ...options, interrupt: { id }, value: value.value, signal })), HTTP_STATUS.ACCEPTED);
  });
  app.post(SESSION_PATH + "/recover", async c => {
    const value = await body(c, ["streamId", "options"]);
    if (value.streamId === undefined) bad(HTTP_ERROR_MESSAGE.CONTINUATION_REQUIRED);
    const options = callOptions(value.options, SESSION_CALL_OPTION_FIELDS);
    const session = await get(c);
    return json(await calls.start(session, signal => session.recover({ ...options, streamId: value.streamId, signal })), HTTP_STATUS.ACCEPTED);
  });
  app.post(SESSION_PATH + "/signals", async c => {
    const value = await body(c, SESSION_SIGNAL_FIELDS);
    if (value.content === undefined) bad(HTTP_ERROR_MESSAGE.CONTENT_REQUIRED);
    await (await get(c)).sendSignal(value as Parameters<Session["sendSignal"]>[0]); return noContent();
  });
  app.post(SESSION_PATH + "/abort", async c => {
    const { reason, streamId } = await body(c, ["reason", "streamId"]);
    if (reason !== undefined && typeof reason !== "string") bad(HTTP_ERROR_MESSAGE.REASON_MUST_BE_STRING);
    if (streamId !== undefined && typeof streamId !== "string") bad("streamId must be a string");
    // A signal cannot refuse a reason, so the route does.
    if (reason !== undefined) assertStorableJson(reason);
    const session = await get(c);
    if (streamId === undefined) await session.abort({ reason });
    else await calls.abort(session, streamId, reason);
    return noContent();
  });
  app.get(SESSION_PATH + "/queue", async c => {
    const session = await read(c);
    return json({ count: session.followUp.count(), isEmpty: session.followUp.isEmpty() });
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
