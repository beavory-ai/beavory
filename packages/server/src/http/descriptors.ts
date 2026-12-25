import { resolveModelSelection, type Agent, type Session, type Thread, type Tool } from "@beavory/core";

/** `sessionsPath` is present only for an Agent registered through a Controller. */
export function agentDescriptor(agent: Agent, sessionsPath?: string) {
  const model = resolveModelSelection(agent.getModel(), null);
  return {
    id: agent.id, model: "ref" in model ? model.ref : model,
    instructions: agent.getInstructions(), limits: agent.getLimits(), contextJsonSchema: agent.contextJsonSchema,
    links: sessionsPath === undefined ? {} : { sessions: sessionsPath },
  };
}
/** Every JSON Schema the tool declares; JSON drops the optional ones it does not. */
export function toolDescriptor(tool: Tool) {
  return {
    name: tool.name, description: tool.description, inputJsonSchema: tool.inputJsonSchema, outputJsonSchema: tool.outputJsonSchema,
    progressJsonSchema: tool.progressJsonSchema, contextJsonSchema: tool.contextJsonSchema,
    payloadJsonSchema: tool.payloadJsonSchema, responseJsonSchema: tool.responseJsonSchema,
  };
}
export function sessionDescriptor(session: Session) {
  return {
    id: session.id, agentId: session.agent.id, scope: session.scope(),
    metadata: session.metadata(), selectedThreadId: session.thread.getId(), model: session.model.info(),
    idle: session.isIdle(), disposed: session.isDisposed()
  };
}
export function threadDescriptor(thread: Thread) { return { id: thread.id, scope: thread.scope() }; }
