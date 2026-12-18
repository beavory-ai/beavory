import type { Agent, Session, Thread } from "@tessar/core";

/** `sessionsPath` is present only for an Agent registered through a Controller. */
export function agentDescriptor(agent: Agent, sessionsPath?: string) {
  const model = agent.getModel();
  return {
    id: agent.id, model: "ref" in model ? model.ref : model,
    instructions: agent.getInstructions(), limits: agent.getLimits(),
    links: sessionsPath === undefined ? {} : { sessions: sessionsPath },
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
