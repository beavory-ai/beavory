import { json, noContent, type EndpointRequest, type EndpointRouter } from "../endpoint.js";
import { EventEnvelope, aggregateUsage, stateChanged, stream as streamEvents, errorInfo, errorFromInfo, type Agent, type StreamEvent } from "@tessar/core";
import { agentDescriptor } from "../descriptors.js";
import { body, query, required, bad, safeError, validateFields, ROUTE_PARAM, HTTP_ERROR_MESSAGE, HTTP_STATUS, wireModel } from "../protocol.js";
import type { RuntimeRegistry } from "../../runtime/runtime-registry.js";
import type { StateEvent, StateSubscription } from "../sse.js";
import type { ThreadStateHub } from "../../runtime/thread-state-hub.js";
import { scoped } from "../access.js";

const AGENTS_PATH = "/api/agents";
export const AGENT_PATH = AGENTS_PATH + "/:agentId";
/** Sessions exist only for an Agent registered through a Controller; the descriptor links them then. */
export const SESSIONS_SEGMENT = "/sessions";
const CONSUMER_TARGET = "consumer";
const FAILED_STATUS = "failed";
export function registerAgents(app: EndpointRouter, runtimes: () => RuntimeRegistry, hub: ThreadStateHub) {
  const getAgent = (c: EndpointRequest) => required(runtimes().agents.get(c.param(ROUTE_PARAM.AGENT_ID)!));
  const describe = (c: EndpointRequest, agent: Agent) => agentDescriptor(agent, runtimes().agentControllers.has(agent.id)
    ? c.prefix + AGENTS_PATH + "/" + encodeURIComponent(agent.id) + SESSIONS_SEGMENT : undefined);
  app.get(AGENTS_PATH, c => { query(c, []); return json([...runtimes().agents.values()].map(agent => describe(c, agent))); });
  app.get(AGENT_PATH, c => { query(c, []); return json(describe(c, getAgent(c))); });
  app.get(AGENT_PATH + "/tools", c => { query(c, []); return json(getAgent(c).listTools().map(tool => ({
    name: tool.name, description: tool.description, inputJsonSchema: tool.inputJsonSchema, outputJsonSchema: tool.outputJsonSchema,
  }))); });
  app.post(AGENT_PATH + "/generate", async c => {
    const { input, options } = await executionBody(c);
    const agent = getAgent(c);
    const result = await agent.generate(input, options);
    return json({ ...result, error: safeError(result.error) });
  });
  const deliver = (events: AsyncIterable<StreamEvent>): StateSubscription => (push, end) => {
    let viewer: ((event: StateEvent) => void) | undefined = push;
    let last: StateEvent | undefined;
    void (async () => {
      try {
        for await (const event of events) {
          hub.observe(event);
          if (event.type === stateChanged) { last = event as StateEvent; viewer?.(last); }
          if (event.type === streamEvents.error && event.payload.target === CONSUMER_TARGET) {
            // Only this viewer failed; do not publish a failure to the shared Thread state.
            viewer?.(new EventEnvelope(stateChanged, { state: {
              threadId: event.threadId ?? null, streamId: event.streamId ?? null, messages: [], currentMessage: null,
              tools: [], interrupt: null, usage: aggregateUsage([]), reason: null, queuedInputs: 0,
              ...last?.payload.state, status: FAILED_STATUS, error: event.payload.error,
            } }, event));
            break;
          }
        }
      } catch (error) {
        console.error(error);
        if (last) viewer?.(new EventEnvelope(stateChanged, { state: { ...last.payload.state, status: FAILED_STATUS, error: errorInfo(error) } }, last));
      } finally {
        end();
      }
    })();
    return () => { viewer = undefined; };
  };
  app.post(AGENT_PATH + "/stream", async c => {
    const { input, options } = await executionBody(c);
    const agent = getAgent(c);
    return { subscribe: deliver(agent.stream(input, options)) };
  });
  app.post(AGENT_PATH + "/resume", async c => {
    const value = await body(c, ["threadId", "interruptId", "value", "scope"]);
    if (!value.threadId || !value.interruptId || !("value" in value)) bad(HTTP_ERROR_MESSAGE.CONTINUATION_REQUIRED);
    const agent = getAgent(c);
    const resume = { interrupt: { id: value.interruptId, threadId: value.threadId }, value: value.value };
    const stream = agent.stream({ resume }, { scope: scoped(c.scope, value.scope) });
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (!first.done && first.value.type === streamEvents.error) {
      await iterator.return?.();
      throw errorFromInfo(first.value.payload.error);
    }
    const events = { async *[Symbol.asyncIterator]() {
      if (!first.done) yield first.value;
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) yield next.value;
    } };
    return { subscribe: deliver(events) };
  });
  app.post(AGENT_PATH + "/signals", async c => {
    const value = await body(c, ["streamId", "threadId", "content", "persist", "tagName", "attributes", "metadata"]);
    const agent = getAgent(c);
    value.scope = c.scope;
    await agent.sendSignal(value as Parameters<typeof agent.sendSignal>[0]); return noContent();
  });
  app.post(AGENT_PATH + "/streams/:streamId/abort", async c => {
    const { reason } = await body(c, ["reason"]);
    if (reason !== undefined && typeof reason !== "string") bad(HTTP_ERROR_MESSAGE.REASON_MUST_BE_STRING);
    const agent = getAgent(c), streamId = c.param(ROUTE_PARAM.STREAM_ID)!;
    await agent.abort(streamId, { reason, scope: c.scope });
    return noContent();
  });
}

async function executionBody(c: EndpointRequest) {
  const value = await body(c, ["input", "options"]);
  if (value.input === undefined) bad(HTTP_ERROR_MESSAGE.INPUT_REQUIRED);
  if (value.options !== undefined) {
    if (!value.options || typeof value.options !== "object" || Array.isArray(value.options) ||
      Object.keys(value.options).some(key => !["model", "modelOptions", "scope", "context", "limits", "id"].includes(key))) bad("Invalid execution options");
    wireModel(value.options.model, true);
    validateFields(value.options);
  }
  const options = value.options ?? {};
  options.scope = scoped(c.scope, options.scope);
  options.id ??= crypto.randomUUID();
  return { input: value.input, options };
}
