import { json, noContent, type EndpointRequest, type EndpointRouter } from "../endpoint.js";
import {
  EventEnvelope, aggregateUsage, stateChanged, stream as streamEvents, errorInfo, errorFromInfo,
  type Agent, type AgentInput, type RecoverTarget, type ResumeTarget, type SendSignalOptions, type StreamEvent,
} from "@beavory/core";
import { agentDescriptor, toolDescriptor } from "../descriptors.js";
import { body, query, required, bad, callOptions, continuationTarget, idHeaders, ROUTE_PARAM, HTTP_ERROR_MESSAGE, AGENT_CALL_OPTION_FIELDS } from "../protocol.js";
import { logFailure, logFailureOf, type ErrorView } from "../error-view.js";
import type { RuntimeRegistry } from "../../runtime/runtime-registry.js";
import type { StateEvent, StateSubscription } from "../sse.js";
import type { ThreadStateHub } from "../../runtime/thread-state-hub.js";
import { scoped } from "../access.js";
import { HttpCalls, type HttpCall } from "../../runtime/calls.js";
import { registerCallAbort } from "./calls.js";

const AGENTS_PATH = "/api/agents";
export const AGENT_PATH = AGENTS_PATH + "/:agentId";
/** Sessions exist only for an Agent registered through a Controller; the descriptor links them then. */
export const SESSIONS_SEGMENT = "/sessions";
const CONSUMER_TARGET = "consumer";
const FAILED_STATUS = "failed";
const EXECUTION_INPUTS = ["input", "resume", "recover"] as const;
/** Core's `SendSignalOptions`; `parity.types.test.ts` checks the list is complete. */
export const AGENT_SIGNAL_FIELDS = ["streamId", "threadId", "scope", "content", "persist", "tagName", "attributes", "metadata"] as const satisfies readonly (keyof SendSignalOptions)[];
export function registerAgents(app: EndpointRouter, runtimes: () => RuntimeRegistry, hub: ThreadStateHub, errors: ErrorView) {
  const calls = new HttpCalls();
  const getAgent = (c: EndpointRequest) => required(runtimes().agents.get(c.param(ROUTE_PARAM.AGENT_ID)!));
  const describe = (c: EndpointRequest, agent: Agent) => agentDescriptor(agent, runtimes().agentControllers.has(agent.id)
    ? c.prefix + AGENTS_PATH + "/" + encodeURIComponent(agent.id) + SESSIONS_SEGMENT : undefined);
  app.get(AGENTS_PATH, c => { query(c, []); return json([...runtimes().agents.values()].map(agent => describe(c, agent))); });
  app.get(AGENT_PATH, c => { query(c, []); return json(describe(c, getAgent(c))); });
  app.get(AGENT_PATH + "/tools", c => { query(c, []); return json(getAgent(c).listTools().map(toolDescriptor)); });
  app.post(AGENT_PATH + "/generate", async c => {
    const { input, options, callId } = await executionBody(c);
    const agent = getAgent(c);
    // `generate()` does not tell when the execution has started, so an abort before that is refused by core, as in process.
    const call = calls.start(agent.id, callId, options.scope, true);
    try {
      const result = await agent.generate(input, { ...options, signal: call.signal });
      if (result.status === FAILED_STATUS) logFailure(result.error);
      for (const tool of result.tools) logFailure(tool.error);
      return json(errors.result(result));
    } finally { call.end(); }
  });
  const deliver = (events: AsyncIterable<StreamEvent>, call: HttpCall): StateSubscription => (push, end) => {
    let viewer: ((event: StateEvent) => void) | undefined = push;
    let last: StateEvent | undefined;
    void (async () => {
      try {
        for await (const event of events) {
          call.started();
          hub.observe(event);
          logFailureOf(event);
          if (event.type === stateChanged) { last = event as StateEvent; viewer?.(last); }
          if (event.type === streamEvents.error && event.payload.target === CONSUMER_TARGET) {
            // Only this viewer failed; do not publish a failure to the shared Thread state.
            viewer?.(new EventEnvelope(stateChanged, {
              state: {
                threadId: event.threadId ?? null, streamId: event.streamId ?? null, messages: [], currentMessage: null,
                tools: [], interrupt: null, output: null, usage: aggregateUsage([]), reason: null, queuedInputs: 0,
                ...last?.payload.state, status: FAILED_STATUS, error: event.payload.error,
              }
            }, event));
            break;
          }
        }
      } catch (error) {
        console.error(error);
        if (last) viewer?.(new EventEnvelope(stateChanged, { state: { ...last.payload.state, status: FAILED_STATUS, error: errorInfo(error) } }, last));
      } finally {
        call.end();
        end();
      }
    })();
    return () => { viewer = undefined; };
  };
  app.post(AGENT_PATH + "/stream", async c => {
    const { input, options, callId, continuation } = await executionBody(c);
    const agent = getAgent(c);
    const call = calls.start(agent.id, callId, options.scope, continuation);
    try { return await open(agent.stream(input, { ...options, signal: call.signal }), call, continuation, options.id); }
    catch (error) { call.end(); throw error; }
  });
  const open = async (stream: ReturnType<Agent["stream"]>, call: HttpCall, continuation: boolean, streamId: string) => {
    // A new input's ids are known now; its admission failure is a failed SSE, so the headers need not wait.
    if (!continuation) return { subscribe: deliver(stream, call), headers: idHeaders({ streamId, threadId: stream.threadId }) };
    // A continuation's first event names its stream; one that core rejects before admission answers with its HTTP status instead of a failed SSE.
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (!first.done && first.value.type === streamEvents.error) {
      await iterator.return?.();
      throw errorFromInfo(first.value.payload.error);
    }
    const events = {
      async *[Symbol.asyncIterator]() {
        if (!first.done) yield first.value;
        for (let next = await iterator.next(); !next.done; next = await iterator.next()) yield next.value;
      }
    };
    const context = first.done ? undefined : first.value;
    return { subscribe: deliver(events, call), headers: idHeaders({ streamId: context?.streamId, threadId: context?.threadId }) };
  };
  registerCallAbort(app, AGENT_PATH, calls, c => getAgent(c).id);
  app.post(AGENT_PATH + "/signals", async c => {
    const value = await body(c, AGENT_SIGNAL_FIELDS);
    if (value.content === undefined) bad(HTTP_ERROR_MESSAGE.CONTENT_REQUIRED);
    const agent = getAgent(c);
    value.scope = scoped(c.scope, value.scope);
    await agent.sendSignal(value as Parameters<typeof agent.sendSignal>[0]); return noContent();
  });
  app.post(AGENT_PATH + "/streams/:streamId/abort", async c => {
    const { reason, scope } = await body(c, ["reason", "scope"]);
    if (reason !== undefined && typeof reason !== "string") bad(HTTP_ERROR_MESSAGE.REASON_MUST_BE_STRING);
    const agent = getAgent(c), streamId = c.param(ROUTE_PARAM.STREAM_ID)!;
    await agent.abort(streamId, { reason, scope: scoped(c.scope, scope) });
    return noContent();
  });
}

async function executionBody(c: EndpointRequest): Promise<{ input: AgentInput; options: Record<string, any>; callId?: string; continuation: boolean }> {
  const value = await body(c, ["input", "resume", "recover", "options", "callId"]);
  const given = EXECUTION_INPUTS.filter(key => value[key] !== undefined);
  if (given.length !== 1) bad(HTTP_ERROR_MESSAGE.ONE_EXECUTION_INPUT);
  const options = callOptions(value.options, AGENT_CALL_OPTION_FIELDS);
  options.scope = scoped(c.scope, options.scope);
  const { callId } = value;
  if (value.resume !== undefined) {
    const resume = continuationTarget(value.resume, "resume", ["interrupt", "value"]);
    continuationTarget(resume.interrupt, "resume.interrupt", ["id", "threadId"]);
    return { input: { resume: resume as ResumeTarget }, options, callId, continuation: true };
  }
  if (value.recover !== undefined)
    return { input: { recover: continuationTarget(value.recover, "recover", ["threadId", "streamId"]) as RecoverTarget }, options, callId, continuation: true };
  options.id ??= crypto.randomUUID();
  return { input: value.input, options, callId, continuation: false };
}
